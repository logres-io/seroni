//! Refused `USAGE` outbox rows loop (`metering-refusals`, `docs/contracts/metering.md` section 4 &
//! 15.12, owner ruling 2026-12-04).

use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;

use jiff::Timestamp;
use regex::Regex;
use serde::Deserialize;
use seroni_core::instant_text;
use seroni_core::metrics::Counter;
use sqlx::PgPool;

use crate::error::MeteringError;
use crate::meter::Meter;

/// Background loop name (health check `background:metering-refusals`).
pub const REFUSALS_LOOP_NAME: &str = "metering-refusals";

/// Service lock name when built with `seroni-locks` (`LockGate`).
pub const REFUSALS_LOCK_NAME: &str = "seroni-metering-refusals";

/// Key written into `outbox_messages.headers` once a refused `USAGE` row has been counted.
pub const REFUSAL_COUNTED_KEY: &str = "fw-usage-refusal-counted";

/// Maximum refused `USAGE` rows processed per pass (oldest first).
pub const REFUSALS_PER_PASS: usize = 200;

/// Lease length for the `seroni-metering-refusals` service lock.
pub const REFUSALS_LEASE: Duration = Duration::from_secs(60);

/// Metric `code` label when the stored error message names no leading uppercase code.
pub const UNKNOWN_CODE: &str = "UNKNOWN";

/// Metric `meter` label when the refused row's payload names a meter not declared in this build
/// (or cannot be parsed as JSON).
pub const UNDECLARED_METER: &str = "undeclared";

/// Atomically marks up to `$2` uncounted refused `USAGE` rows (status `2` `BAD_REQUEST` or `5`
/// `FORBIDDEN`) by inserting `fw-usage-refusal-counted` into `headers` (preserving any existing
/// trace headers) and returns them without altering `status`, `error_message`, `retry_count`, or
/// `updated_at`.
const TAKE_REFUSALS_SQL: &str = r"UPDATE outbox_messages o
   SET headers = COALESCE(o.headers, '{}'::jsonb) || jsonb_build_object('fw-usage-refusal-counted', $1::text)
  FROM (SELECT id FROM outbox_messages
         WHERE type = 'USAGE' AND status IN (2, 5) AND headers -> 'fw-usage-refusal-counted' IS NULL
         ORDER BY created_at, id LIMIT $2 FOR UPDATE SKIP LOCKED) r
 WHERE o.id = r.id
RETURNING o.id, o.status, COALESCE(o.error_message, '') AS error_message, o.payload, COALESCE(o.client_id, '') AS client_id";

fn refusal_code_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex literal is valid")]
        Regex::new(r"^([A-Z][A-Z0-9_]{0,63}):").expect("valid refusal code regex")
    })
}

/// Extracts the bounded refusal code from a stored `error_message`: strips up to 3 leading
/// processor markers (`[blocking] `, `[skipped by operator] `, `[skipped before upgrade] `) and
/// takes the leading uppercase word (`[A-Z][A-Z0-9_]{0,63}`) before the first colon, or
/// [`UNKNOWN_CODE`]. Never returns the rest of the message text.
#[must_use]
pub fn extract_refusal_code(message: &str) -> &str {
    let mut rest = message;
    for _ in 0..3 {
        if !rest.starts_with('[') {
            break;
        }
        let Some(end) = rest.find("] ") else {
            break;
        };
        rest = &rest[end + 2..];
    }
    if let Some(caps) = refusal_code_regex().captures(rest)
        && let Some(m) = caps.get(1)
    {
        return m.as_str();
    }
    UNKNOWN_CODE
}

fn refusal_status_name(status: i16) -> &'static str {
    if status == 5 {
        "FORBIDDEN"
    } else {
        "BAD_REQUEST"
    }
}

#[derive(Deserialize)]
struct PayloadMeter {
    meter: String,
}

fn bounded_meter<'a>(declared: &'a HashMap<String, Meter>, payload: &str) -> &'a str {
    let Ok(parsed) = serde_json::from_str::<PayloadMeter>(payload) else {
        return UNDECLARED_METER;
    };
    declared
        .get(&parsed.meter)
        .map_or(UNDECLARED_METER, |m| m.code())
}

#[derive(sqlx::FromRow)]
struct RefusedRow {
    id: String,
    status: i16,
    error_message: String,
    payload: String,
    client_id: String,
}

/// Executes one bounded pass over refused `USAGE` rows in `outbox_messages`:
/// marks up to [`REFUSALS_PER_PASS`] rows with [`REFUSAL_COUNTED_KEY`] in `headers`, then
/// increments `fw_usage_refused_total{meter,code}` and logs one `ERROR` line per row.
pub(crate) async fn run_pass(
    pool: &PgPool,
    now: Timestamp,
    declared: &HashMap<String, Meter>,
    refused_counter: &Counter,
) -> Result<usize, MeteringError> {
    let mark = instant_text(now);
    let limit = i64::try_from(REFUSALS_PER_PASS).unwrap_or(200);
    let rows: Vec<RefusedRow> = sqlx::query_as(TAKE_REFUSALS_SQL)
        .bind(&mark)
        .bind(limit)
        .fetch_all(pool)
        .await
        .map_err(|e| MeteringError::Database(e.to_string()))?;

    for row in &rows {
        let meter = bounded_meter(declared, &row.payload);
        let code = extract_refusal_code(&row.error_message);
        if let Ok(series) = refused_counter.labels(&[meter, code]) {
            series.inc();
        }
        tracing::error!(
            module = "metering",
            id = %row.id,
            meter = meter,
            code = code,
            status = refusal_status_name(row.status),
            client = %row.client_id,
            "usage refused by the platform: the row is kept and not retried; this is a bug in the application"
        );
    }

    Ok(rows.len())
}
