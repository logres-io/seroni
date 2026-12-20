//! Conformance tests for `seroni-metering` (`docs/contracts/metering.md` and
//! `conformance/outbox/outbox-usage.json`):
//!
//! 1. Byte-for-byte `USAGE` outbox payloads against `conformance/outbox/outbox-usage.json`
//!    (valid cases and invalid cases).
//! 2. Advisory quota check cache, headroom/exceeded rules, TTL=0, timeout, and
//!    `WhenUnavailable::{Allow, Refuse}`.
//! 3. `CheckAnswer::refusal()` HTTP mapping (`429 QUOTA_EXCEEDED` with `Retry-After` and details,
//!    never leaking `quota`/`used`; `503 UNAVAILABLE` with `Retry-After: 1`).
//! 4. `APP_ENV` log-driver refusal outside `local`/`test` and start-up problem collection.
//! 5. `metering-refusals` loop idempotency, header preservation, bounded labels, batch cap,
//!    concurrent replicas, lock-gating, and loop registration.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body;
use jiff::{SignedDuration, Timestamp};
use serde::Serialize;
use serde_json::Value;
use seroni_conformance::json;
use seroni_core::config::Environment;
use seroni_core::metrics::Metrics;
use seroni_core::{
    AppBuilder, AppName, Boot, ClientId, Clock, Context, CorrelationId, ManualClock, ServiceError,
    StartupError, parse_instant,
};
use seroni_db::{Db, Reader, migrations};
use seroni_locks::{LockStores, Locks, LocksModule};
use seroni_metering::testing::{TestMeteringPlatform, recorded};
use seroni_metering::{
    CODE_QUOTA_EXCEEDED, CheckAnswer, CheckQuestion, CheckReply, Meter, MeteringDriver,
    MeteringModule, Meters, PlatformCheckError, QuotaWindow, REFUSAL_COUNTED_KEY,
    REFUSALS_LOOP_NAME, REFUSALS_PER_PASS, RecordOptions, RemainingLimit, SYNC_CATEGORY,
    UNDECLARED_METER, UNKNOWN_CODE, WhenUnavailable, format_usage_payload,
};
use seroni_usecase::{
    Authorized, DomainEvent, ErrorCode, EventMetadata, EventType, Grant, Plan, UseCase,
    UseCaseError, UseCaseName, UseCases, Valid, migration_set as outbox_migrations,
};
use sqlx::PgPool;
use tempfile::tempdir;

fn test_now() -> Timestamp {
    parse_instant("2026-12-04T10:15:30.120Z").unwrap()
}

fn dispatched() -> Meter {
    Meter::new(
        "orders:fulfilment:shipment:dispatched",
        "count",
        "Shipments dispatched",
        "One per shipment handed to a carrier.",
    )
}

fn rendered() -> Meter {
    Meter::new(
        "orders:documents:document:pages-rendered",
        "pages",
        "Pages rendered",
        "",
    )
}

fn counter_value(metrics: &Metrics, name: &str, labels: &[&str]) -> f64 {
    let snap = metrics.snapshot();
    for fam in snap.families() {
        if fam.name == name {
            for sample in &fam.samples {
                if sample.label_values.len() == labels.len()
                    && sample
                        .label_values
                        .iter()
                        .zip(labels.iter())
                        .all(|(a, b)| a == b)
                {
                    return sample.value;
                }
            }
        }
    }
    0.0
}

struct Env {
    meters: Meters,
    platform: Arc<TestMeteringPlatform>,
    clock: Arc<ManualClock>,
    metrics: Metrics,
    pool: PgPool,
    runner: UseCases,
    cx: Context,
    has_refusals_loop: bool,
}

#[derive(Default)]
struct EnvOpts<'a> {
    env: Vec<(&'a str, &'a str)>,
    meters: Option<Vec<Meter>>,
    platform: Option<Arc<TestMeteringPlatform>>,
    pool: Option<PgPool>,
    no_db: bool,
    with_locks: Option<Vec<&'a str>>,
}

async fn try_build_env(opts: EnvOpts<'_>) -> Result<Env, StartupError> {
    let pool = match opts.pool {
        Some(p) => p,
        None => {
            let test_db = seroni_test::postgres()
                .await
                .unwrap()
                .fresh_database()
                .await
                .unwrap();
            let p = PgPool::connect(&test_db.url).await.unwrap();
            migrations::apply("main", &p, &[outbox_migrations()])
                .await
                .unwrap();
            p
        }
    };
    let db = Db::from_pool("main", pool.clone(), false);
    let clock = Arc::new(ManualClock::starting_at(test_now()));
    let cfg_dir = tempdir().unwrap();

    let mut pairs = vec![("APP_ENV", "test")];
    for (k, v) in opts.env {
        if k == "APP_ENV" {
            pairs[0] = (k, v);
        } else {
            pairs.push((k, v));
        }
    }

    let mut app = AppBuilder::new(AppName::of("orders"))
        .config_dir(cfg_dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs(pairs));

    let meter_list = opts
        .meters
        .unwrap_or_else(|| vec![dispatched(), rendered()]);
    let declared = app.module(MeteringModule::new(meter_list));
    let _locks_declared = if opts.with_locks.is_some() {
        Some(app.module(LocksModule))
    } else {
        None
    };

    let configured = app.configure().await?;
    let platform = opts
        .platform
        .unwrap_or_else(|| Arc::new(TestMeteringPlatform::new("orders")));

    let meters_slot = Arc::new(Mutex::new(None));
    let metrics_slot = Arc::new(Mutex::new(None));
    let runner_slot = Arc::new(Mutex::new(None));
    let refusals_loop_slot = Arc::new(Mutex::new(false));

    let m_slot = Arc::clone(&meters_slot);
    let met_slot = Arc::clone(&metrics_slot);
    let r_slot = Arc::clone(&runner_slot);
    let rl_slot = Arc::clone(&refusals_loop_slot);
    let db_for_build = db.clone();
    let plat_for_build = Arc::clone(&platform);
    let no_db = opts.no_db;
    let lock_stores: Option<Vec<String>> = opts
        .with_locks
        .map(|v| v.into_iter().map(str::to_owned).collect());

    let _built = configured
        .build(async move |boot: &mut Boot| {
            let built_locks = match lock_stores {
                Some(stores) => {
                    let mut lb = Locks::builder();
                    for name in stores {
                        lb = lb.store(&name, LockStores::memory());
                    }
                    Some(lb.build().await?)
                }
                None => None,
            };
            let mut builder = Meters::builder(boot, &declared).platform(plat_for_build);
            if !no_db {
                builder = builder.db(&db_for_build);
            }
            if let Some(ref locks) = built_locks {
                builder = builder.locks(locks);
            }
            let meters = builder.build()?;
            let runner = UseCases::new(
                db_for_build,
                boot.clock(),
                boot.ids().clone(),
                boot.metrics(),
            )
            .unwrap();
            *rl_slot.lock().unwrap() = boot
                .health()
                .criticality(&format!("background:{REFUSALS_LOOP_NAME}"))
                .is_some();
            *m_slot.lock().unwrap() = Some(meters);
            *met_slot.lock().unwrap() = Some(boot.metrics().clone());
            *r_slot.lock().unwrap() = Some(runner);
            Ok(())
        })
        .await?;

    let cx = Context::new(ClientId::new("acme").unwrap())
        .with_correlation(CorrelationId::new("corr-1").unwrap());

    Ok(Env {
        meters: meters_slot.lock().unwrap().take().unwrap(),
        platform,
        clock,
        metrics: metrics_slot.lock().unwrap().take().unwrap(),
        pool,
        runner: runner_slot.lock().unwrap().take().unwrap(),
        cx,
        has_refusals_loop: *refusals_loop_slot.lock().unwrap(),
    })
}

async fn new_env(opts: EnvOpts<'_>) -> Env {
    try_build_env(opts).await.unwrap()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DummyEvent {
    #[serde(skip)]
    meta: EventMetadata,
    entity_id: String,
}

impl DomainEvent for DummyEvent {
    const TYPE: EventType = EventType::of("orders:fulfilment:shipment:dispatched");
    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct RecordOnlyUc {
    meters: Meters,
    meter: Meter,
    quantity: i64,
    reference: Option<String>,
    clock: Arc<ManualClock>,
}

impl UseCase for RecordOnlyUc {
    const NAME: UseCaseName = UseCaseName::of("record-usage");
    type Command = String;
    type Event = DummyEvent;

    async fn authorize(
        &self,
        _ctx: &Context,
        _cmd: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::public())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let opts = match &self.reference {
            Some(r) => RecordOptions::with_reference(r.clone()),
            None => RecordOptions::default(),
        };
        let step = self
            .meters
            .record(ctx, &self.meter, self.quantity, opts)
            .map_err(|_| UseCaseError::internal(ErrorCode::of("EXECUTE")))?;
        let ev = DummyEvent {
            meta: EventMetadata::new(
                format!("ev_{}", cmd.as_str()),
                DummyEvent::TYPE,
                cmd.as_str(),
                self.clock.now(),
                ctx,
            ),
            entity_id: (*cmd).clone(),
        };
        Ok(Plan::emit(ev).and_step(step))
    }
}

async fn record_usage_row(e: &Env, meter: Meter, tag: &str) -> String {
    let uc = RecordOnlyUc {
        meters: e.meters.clone(),
        meter,
        quantity: 3,
        reference: Some(format!("ref-{tag}")),
        clock: Arc::clone(&e.clock),
    };
    e.runner.run(&uc, &e.cx, tag.to_owned()).await.unwrap();
    sqlx::query_scalar(
        "SELECT id FROM outbox_messages WHERE type = 'USAGE' AND payload LIKE '%\"reference\":\"ref-' || $1 || '\"%'",
    )
    .bind(tag)
    .fetch_one(&e.pool)
    .await
    .unwrap()
}

async fn mark_refused(pool: &PgPool, id: &str, status: i16, message: &str) {
    let updated = seroni_db::PgTimestamptz(
        test_now()
            .checked_add(SignedDuration::from_mins(1))
            .unwrap(),
    );
    sqlx::query(
        "UPDATE outbox_messages SET status = $2, error_message = $3, retry_count = LEAST(retry_count + 1, 32767), updated_at = $4 WHERE id = $1",
    )
    .bind(id)
    .bind(status)
    .bind(message)
    .bind(updated)
    .execute(pool)
    .await
    .unwrap();
}

// ============================================================================================
// 1. conformance/outbox/outbox-usage.json byte-for-byte payload and invalid vector checks
// ============================================================================================

#[test]
fn outbox_usage_payloads_match_conformance_vectors_byte_for_byte() {
    let doc = json("outbox/outbox-usage.json");
    let cases = doc["cases"].as_array().unwrap();
    assert!(!cases.is_empty());

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let writer_client = case["writerClientCode"].as_str().unwrap();
        let usage = &case["usage"];
        let row = &case["row"];

        let client = usage["clientCode"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(writer_client);
        let occurred_at = parse_instant(usage["occurredAt"].as_str().unwrap()).unwrap();
        let got = format_usage_payload(
            row["id"].as_str().unwrap(),
            usage["meter"].as_str().unwrap(),
            usage["quantity"].as_i64().unwrap(),
            occurred_at,
            client,
            usage["correlationId"].as_str().unwrap(),
            usage["reference"].as_str(),
        )
        .unwrap();

        let want = row["payload"].as_str().unwrap();
        assert_eq!(
            got.as_bytes(),
            want.as_bytes(),
            "case '{name}':\n got: {got}\nwant: {want}"
        );
        assert_eq!(row["type"].as_str().unwrap(), "USAGE");
    }
}

#[tokio::test]
async fn outbox_usage_invalid_vectors_are_rejected() {
    let doc = json("outbox/outbox-usage.json");
    let invalid = doc["invalid"].as_array().unwrap();
    assert!(!invalid.is_empty());

    let e = new_env(EnvOpts {
        meters: Some(vec![Meter::new(
            "shop:sales:order:placed",
            "count",
            "Order placed",
            "",
        )]),
        platform: Some(Arc::new(TestMeteringPlatform::new("shop"))),
        env: vec![("METERING_REFUSALS_INTERVAL", "0s")],
        no_db: true,
        ..EnvOpts::default()
    })
    .await;

    for case in invalid {
        let name = case["name"].as_str().unwrap();
        let code = case["code"].as_str().unwrap();
        let usage = &case["usage"];

        if code == "METER_INVALID" {
            let bad = Meter::new(usage["meter"].as_str().unwrap(), "count", "A meter", "");
            assert!(
                !bad.problems(None).is_empty(),
                "case '{name}': invalid meter was accepted"
            );
            continue;
        }

        // Cases for inputs that have no way in through seroni-metering's typed Rust API:
        // - caller-chosen id (the framework generates a TSID)
        // - missing instant (always from injected Clock)
        // - missing correlation id (Context always carries a non-blank CorrelationId)
        // - blank/empty client (ClientId rejects blank/empty)
        if usage["id"].as_str().is_some_and(|s| !s.is_empty())
            || usage["occurredAt"].is_null()
            || usage["correlationId"].as_str().is_none_or(str::is_empty)
        {
            continue;
        }
        let writer_client = case["writerClientCode"].as_str().unwrap();
        let client = usage["clientCode"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(writer_client);
        if client.trim().is_empty() {
            assert!(
                ClientId::new(client).is_err(),
                "case '{name}': blank client must fail ClientId::new"
            );
            continue;
        }

        let cx = Context::new(ClientId::new(client).unwrap()).with_correlation(
            CorrelationId::new(usage["correlationId"].as_str().unwrap()).unwrap(),
        );
        let opts = match usage["reference"].as_str() {
            Some(r) => RecordOptions::with_reference(r),
            None => RecordOptions::default(),
        };
        let meter = Meter::new(
            usage["meter"].as_str().unwrap(),
            "count",
            "Order placed",
            "",
        );
        let res = e
            .meters
            .record(&cx, &meter, usage["quantity"].as_i64().unwrap(), opts);
        assert!(
            res.is_err(),
            "case '{name}' ({code}) must be rejected by Meters::record"
        );
    }
}

#[tokio::test]
async fn outbox_usage_written_to_postgres_matches_vector_payload_format() {
    let doc = json("outbox/outbox-usage.json");
    let case2 = &doc["cases"][1];
    let usage = &case2["usage"];
    let occurred_at = parse_instant(usage["occurredAt"].as_str().unwrap()).unwrap();
    let meter = Meter::new(
        usage["meter"].as_str().unwrap(),
        "bytes",
        "Bytes written",
        "",
    );

    let e = new_env(EnvOpts {
        meters: Some(vec![meter.clone()]),
        platform: Some(Arc::new(TestMeteringPlatform::new("files"))),
        ..EnvOpts::default()
    })
    .await;
    e.clock.set(occurred_at);

    let cx = Context::new(ClientId::new(usage["clientCode"].as_str().unwrap()).unwrap())
        .with_correlation(CorrelationId::new(usage["correlationId"].as_str().unwrap()).unwrap());
    let uc = RecordOnlyUc {
        meters: e.meters.clone(),
        meter: meter.clone(),
        quantity: usage["quantity"].as_i64().unwrap(),
        reference: usage["reference"].as_str().map(str::to_owned),
        clock: Arc::clone(&e.clock),
    };
    e.runner.run(&uc, &cx, "obj_1".to_owned()).await.unwrap();

    let rows = recorded(&e.pool).await.unwrap();
    assert_eq!(rows.len(), 1);
    let expected_payload = case2["row"]["payload"]
        .as_str()
        .unwrap()
        .replace(case2["row"]["id"].as_str().unwrap(), &rows[0].id);
    assert_eq!(rows[0].payload, expected_payload);
    assert_eq!(rows[0].client_id, "globex");

    // Verify message_group is NULL per contract.
    let mg: Option<String> =
        sqlx::query_scalar("SELECT message_group FROM outbox_messages WHERE id = $1")
            .bind(&rows[0].id)
            .fetch_one(&e.pool)
            .await
            .unwrap();
    assert_eq!(mg, None);

    // Verify sync payload carries METERS category.
    let sync = e.meters.meter_definitions();
    assert_eq!(sync.category, SYNC_CATEGORY);
    assert_eq!(sync.meters.len(), 1);
    assert_eq!(sync.meters[0].code, meter.code());
}

// ============================================================================================
// 2. Quota check cache, WhenUnavailable::{Allow, Refuse}, and 429/503 refusal mapping
// ============================================================================================

#[tokio::test]
async fn quota_check_cache_headroom_window_cap_ttl_zero_and_isolation() {
    let e = new_env(EnvOpts::default()).await;
    let month_end = parse_instant("2027-01-01T00:00:00Z").unwrap();

    // Limited answer with remaining = 9 for quantity = 1 -> headroom = 10.
    e.platform.answer(
        "acme",
        dispatched().code(),
        CheckReply::allowed(9, QuotaWindow::Day, month_end),
    );
    let first = e
        .meters
        .check(&e.cx, &dispatched(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(
        first,
        CheckAnswer::Allowed {
            limit: Some(RemainingLimit {
                remaining: 9,
                window: QuotaWindow::Day,
                window_ends_at: month_end,
            }),
            not_asked: false,
            cached: false,
        }
    );

    // Quantity 4 <= headroom 10 -> served from cache with remaining = 6.
    let cached = e
        .meters
        .check(&e.cx, &dispatched(), 4, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(
        cached,
        CheckAnswer::Allowed {
            limit: Some(RemainingLimit {
                remaining: 6,
                window: QuotaWindow::Day,
                window_ends_at: month_end,
            }),
            not_asked: false,
            cached: true,
        }
    );
    assert_eq!(e.platform.questions().len(), 1);
    assert_eq!(
        e.platform.questions()[0],
        CheckQuestion {
            meter: dispatched().code().to_owned(),
            quantity: 1,
            client_code: "acme".to_owned(),
        }
    );

    // Quantity 11 > headroom 10 -> asks platform again.
    let _ = e
        .meters
        .check(&e.cx, &dispatched(), 11, WhenUnavailable::Refuse)
        .await
        .unwrap();
    // Another client and another meter -> each asks platform.
    let globex = e.cx.for_client(ClientId::new("globex").unwrap());
    let _ = e
        .meters
        .check(&globex, &dispatched(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    let _ = e
        .meters
        .check(&e.cx, &rendered(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(e.platform.questions().len(), 4);

    // Advance past 10s TTL -> asks again.
    e.clock.advance(SignedDuration::from_secs(10));
    let _ = e
        .meters
        .check(&e.cx, &rendered(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(e.platform.questions().len(), 5);
    assert_eq!(
        counter_value(
            &e.metrics,
            "fw_usage_checks_total",
            &[dispatched().code(), "allowed_cached"]
        ),
        1.0
    );

    // Exceeded answer is cached at most until its window ends, and only for quantities that exceed.
    let ends = e
        .clock
        .now()
        .checked_add(SignedDuration::from_secs(3))
        .unwrap();
    e.platform.answer(
        "acme",
        dispatched().code(),
        CheckReply::exceeded(10, 8, QuotaWindow::Hour, ends),
    );
    e.platform.clear_questions();
    let _ = e
        .meters
        .check(&e.cx, &dispatched(), 5, WhenUnavailable::Refuse)
        .await
        .unwrap();
    let ex_cached = e
        .meters
        .check(&e.cx, &dispatched(), 3, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert!(matches!(
        ex_cached,
        CheckAnswer::QuotaExceeded { cached: true, .. }
    ));
    assert_eq!(e.platform.questions().len(), 1);

    // 8 + 2 == 10 fits the window -> asks platform again.
    let _ = e
        .meters
        .check(&e.cx, &dispatched(), 2, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(e.platform.questions().len(), 2);

    // Advance 3s to window end (well before 10s TTL) -> cache expired, asks again.
    e.clock.advance(SignedDuration::from_secs(3));
    let _ = e
        .meters
        .check(&e.cx, &dispatched(), 5, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(e.platform.questions().len(), 3);
    assert_eq!(
        counter_value(
            &e.metrics,
            "fw_usage_checks_total",
            &[dispatched().code(), "exceeded_cached"]
        ),
        1.0
    );

    // Cache TTL 0s keeps nothing.
    let no_cache = new_env(EnvOpts {
        env: vec![
            ("METERING_CHECK_CACHE_TTL", "0s"),
            ("METERING_REFUSALS_INTERVAL", "0s"),
        ],
        no_db: true,
        ..EnvOpts::default()
    })
    .await;
    let _ = no_cache
        .meters
        .check(&no_cache.cx, &dispatched(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    let _ = no_cache
        .meters
        .check(&no_cache.cx, &dispatched(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(no_cache.platform.questions().len(), 2);
}

#[tokio::test]
async fn exceeded_and_unavailable_refusal_http_mapping_and_timeout() {
    let e = new_env(EnvOpts::default()).await;

    // 1. Exceeded -> 429 QUOTA_EXCEEDED with Retry-After rounded up, details, no quota/used leaked.
    let hour_end = parse_instant("2026-12-04T11:00:00Z").unwrap(); // 44m29.88s after test_now()
    e.platform.answer(
        "acme",
        dispatched().code(),
        CheckReply::exceeded(1000, 1000, QuotaWindow::Hour, hour_end),
    );
    let ex = e
        .meters
        .check(&e.cx, &dispatched(), 1, WhenUnavailable::Allow)
        .await
        .unwrap();
    assert!(!ex.is_allowed());
    let http_err = ex.refusal().expect("429 refusal");
    assert_eq!(http_err.status_code(), 429);
    assert_eq!(http_err.code(), CODE_QUOTA_EXCEEDED);
    let resp = http_err.into_response();
    assert_eq!(resp.status().as_u16(), 429);
    assert_eq!(
        resp.headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok()),
        Some("2670")
    );
    let raw_body = body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    let text = String::from_utf8(raw_body.to_vec()).unwrap();
    assert!(text.contains(r#""error":"QUOTA_EXCEEDED""#), "{text}");
    assert!(
        text.contains(r#""meter":"orders:fulfilment:shipment:dispatched""#),
        "{text}"
    );
    assert!(text.contains(r#""window":"HOUR""#), "{text}");
    assert!(
        text.contains(r#""windowEndsAt":"2026-12-04T11:00:00Z""#),
        "{text}"
    );
    assert!(!text.contains("1000"), "quota/used leaked: {text}");

    // 2. WhenUnavailable::{Allow, Refuse} + never cached (advance past TTL from step 1 first).
    e.clock.advance(SignedDuration::from_secs(10));
    e.platform.fail(Some(PlatformCheckError::Unavailable(
        "connection refused".to_owned(),
    )));
    let allow_outage = e
        .meters
        .check(&e.cx, &dispatched(), 1, WhenUnavailable::Allow)
        .await
        .unwrap();
    assert_eq!(
        allow_outage,
        CheckAnswer::Allowed {
            limit: None,
            not_asked: true,
            cached: false,
        }
    );
    assert!(allow_outage.refusal().is_none());

    let refuse_outage = e
        .meters
        .check(&e.cx, &dispatched(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(
        refuse_outage,
        CheckAnswer::Unavailable {
            meter: dispatched().code().to_owned(),
        }
    );
    let err_503 = refuse_outage.refusal().expect("503 refusal");
    assert_eq!(err_503.status_code(), 503);
    assert_eq!(err_503.code(), "UNAVAILABLE");
    let resp_503 = err_503.into_response();
    assert_eq!(resp_503.status().as_u16(), 503);
    assert_eq!(
        resp_503
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );
    assert_eq!(
        counter_value(
            &e.metrics,
            "fw_usage_checks_total",
            &[dispatched().code(), "unavailable"]
        ),
        2.0
    );

    // Platform 4xx refusal is also treated as unavailable.
    e.platform.fail(Some(PlatformCheckError::Refused {
        status: 404,
        code: "METER_NOT_FOUND".to_owned(),
    }));
    let refused_check = e
        .meters
        .check(&e.cx, &dispatched(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert!(matches!(refused_check, CheckAnswer::Unavailable { .. }));

    // Recovery is immediate because unavailable is never cached.
    e.platform.fail(None);
    e.platform
        .answer("acme", dispatched().code(), CheckReply::unlimited());
    let recovered = e
        .meters
        .check(&e.cx, &dispatched(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(
        recovered,
        CheckAnswer::Allowed {
            limit: None,
            not_asked: false,
            cached: false,
        }
    );

    // 3. Timeout enforcement.
    let slow = new_env(EnvOpts {
        env: vec![
            ("METERING_CHECK_TIMEOUT", "50ms"),
            ("METERING_REFUSALS_INTERVAL", "0s"),
        ],
        no_db: true,
        ..EnvOpts::default()
    })
    .await;
    slow.platform.set_delay(Some(Duration::from_secs(2)));
    let timed_out = slow
        .meters
        .check(&slow.cx, &dispatched(), 1, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(
        timed_out,
        CheckAnswer::Unavailable {
            meter: dispatched().code().to_owned(),
        }
    );
}

// ============================================================================================
// 3. APP_ENV log-driver refusal & start-up problem collection
// ============================================================================================

#[tokio::test]
async fn startup_reports_all_meter_driver_env_and_locks_problems_together() {
    // 1. Log driver refused outside local/test.
    for bad_env in ["production", "staging"] {
        let err = try_build_env(EnvOpts {
            env: vec![("APP_ENV", bad_env), ("METERING_DRIVER", "log")],
            no_db: true,
            ..EnvOpts::default()
        })
        .await
        .err()
        .expect("log driver outside local/test must fail");
        assert!(
            err.problems()
                .iter()
                .any(|p| p.key() == Some("metering.driver")
                    && p.message()
                        .contains("allowed only when APP_ENV is local or test")),
            "env={bad_env}: {err}"
        );
    }

    // Allowed in local and test.
    for ok_env in ["local", "test"] {
        let env = new_env(EnvOpts {
            env: vec![("APP_ENV", ok_env), ("METERING_DRIVER", "log")],
            no_db: true,
            ..EnvOpts::default()
        })
        .await;
        assert_eq!(env.meters.driver(), MeteringDriver::Log);
    }

    // 2. Multiple meter problems collected together.
    let err = try_build_env(EnvOpts {
        meters: Some(vec![
            dispatched(),
            Meter::new("orders:fulfilment:shipment", "count", "Three segments", ""),
            Meter::new(
                "billing:usage:invoice:sent",
                "count",
                "Wrong application",
                "",
            ),
            Meter::new(
                "orders:fulfilment:shipment:dispatched",
                "count",
                "Duplicate",
                "",
            ),
            Meter::new("orders:storage:object:bytes", "Bytes", "", ""),
        ]),
        ..EnvOpts::default()
    })
    .await
    .err()
    .expect("bad meters must fail");
    let msgs: Vec<String> = err.problems().iter().map(ToString::to_string).collect();
    assert_eq!(msgs.len(), 5, "{msgs:#?}");
    assert!(
        msgs.iter()
            .any(|m| m.contains("four")
                || m.contains("{application}:{subdomain}:{aggregate}:{meter}"))
    );
    assert!(
        msgs.iter()
            .any(|m| m.contains("not this application's 'orders'"))
    );
    assert!(msgs.iter().any(|m| m.contains("two meters have the code")));
    assert!(msgs.iter().any(|m| m.contains(r#"unit "Bytes""#)));
    assert!(msgs.iter().any(|m| m.contains("name is 1 to 100")));

    // 3. Disabled platform refused under platform driver.
    let disabled = Arc::new(TestMeteringPlatform::new("orders"));
    disabled.disable();
    let err = try_build_env(EnvOpts {
        platform: Some(disabled),
        ..EnvOpts::default()
    })
    .await
    .err()
    .expect("disabled platform must fail");
    assert!(
        err.problems()
            .iter()
            .any(|p| p.key() == Some("metering.driver"))
    );

    // 4. Platform driver without db fails unless refusals interval is 0s; invalid interval fails.
    let err = try_build_env(EnvOpts {
        no_db: true,
        ..EnvOpts::default()
    })
    .await
    .err()
    .expect("missing db must fail when refusals interval > 0");
    assert!(
        err.problems()
            .iter()
            .any(|p| p.key() == Some("metering.refusals.interval"))
    );

    assert!(
        try_build_env(EnvOpts {
            no_db: true,
            env: vec![("METERING_REFUSALS_INTERVAL", "0s")],
            ..EnvOpts::default()
        })
        .await
        .is_ok()
    );

    let err = try_build_env(EnvOpts {
        env: vec![("METERING_REFUSALS_INTERVAL", "5s")],
        ..EnvOpts::default()
    })
    .await
    .err()
    .expect("5s interval must fail");
    assert!(
        err.problems()
            .iter()
            .any(|p| p.message().contains("must be 0s (off) or from 10s to 1h"))
    );

    // 5. Locks without a configured default store fails; with a store succeeds.
    let err = try_build_env(EnvOpts {
        with_locks: Some(vec![]),
        ..EnvOpts::default()
    })
    .await
    .err()
    .expect("locks without store must fail");
    assert!(
        err.problems()
            .iter()
            .any(|p| p.message().contains("lock instance")),
        "{err}"
    );
    assert!(
        try_build_env(EnvOpts {
            with_locks: Some(vec!["main"]),
            ..EnvOpts::default()
        })
        .await
        .is_ok()
    );
}

// ============================================================================================
// 4. metering-refusals loop idempotency, headers, bounded labels, batching, concurrency
// ============================================================================================

#[tokio::test]
async fn refusals_loop_counts_once_preserves_columns_and_trace_headers() {
    let e = new_env(EnvOpts::default()).await;

    let not_found = record_usage_row(&e, dispatched(), "shp_1").await;
    let forbidden = record_usage_row(&e, rendered(), "shp_2").await;
    let pending = record_usage_row(&e, dispatched(), "shp_3").await;

    // Existing traceparent header must survive marking.
    let tp = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    sqlx::query("UPDATE outbox_messages SET headers = jsonb_build_object('traceparent', $2::text) WHERE id = $1")
        .bind(&not_found)
        .bind(tp)
        .execute(&e.pool)
        .await
        .unwrap();

    mark_refused(
        &e.pool,
        &not_found,
        2,
        "[blocking] METER_NOT_FOUND: no meter orders:fulfilment:shipment:dispatched",
    )
    .await;
    mark_refused(
        &e.pool,
        &forbidden,
        5,
        "[blocking] CLIENT_FORBIDDEN: the application does not serve acme",
    )
    .await;

    let before: (i16, i16, String, seroni_db::PgTimestamptz) = sqlx::query_as(
        "SELECT status, retry_count, COALESCE(error_message, ''), updated_at FROM outbox_messages WHERE id = $1",
    )
    .bind(&not_found)
    .fetch_one(&e.pool)
    .await
    .unwrap();

    // First pass counts both refused rows; second pass is idempotent (counts 0).
    assert_eq!(e.meters.run_refusals_pass(&e.pool).await.unwrap(), 2);
    assert_eq!(e.meters.run_refusals_pass(&e.pool).await.unwrap(), 0);

    assert_eq!(
        counter_value(
            &e.metrics,
            "fw_usage_refused_total",
            &[dispatched().code(), "METER_NOT_FOUND"]
        ),
        1.0
    );
    assert_eq!(
        counter_value(
            &e.metrics,
            "fw_usage_refused_total",
            &[rendered().code(), "CLIENT_FORBIDDEN"]
        ),
        1.0
    );

    // Status, retry_count, error_message, updated_at are completely untouched.
    let after: (i16, i16, String, seroni_db::PgTimestamptz, Value) = sqlx::query_as(
        "SELECT status, retry_count, COALESCE(error_message, ''), updated_at, COALESCE(headers, '{}'::jsonb) FROM outbox_messages WHERE id = $1",
    )
    .bind(&not_found)
    .fetch_one(&e.pool)
    .await
    .unwrap();
    assert_eq!(
        (after.0, after.1, after.2, after.3.0),
        (before.0, before.1, before.2, before.3.0)
    );
    assert_eq!(after.4["traceparent"].as_str(), Some(tp));
    assert!(after.4[REFUSAL_COUNTED_KEY].as_str().is_some());

    // Pending row was never touched.
    let pending_state: (i16, Option<Value>) =
        sqlx::query_as("SELECT status, headers FROM outbox_messages WHERE id = $1")
            .bind(&pending)
            .fetch_one(&e.pool)
            .await
            .unwrap();
    assert_eq!(pending_state.0, 0);
    assert_eq!(pending_state.1, None);
}

#[tokio::test]
async fn refusals_loop_ignores_non_refused_rows_and_bounds_labels() {
    let e = new_env(EnvOpts::default()).await;

    // Status 6 (retryable), already-counted status 2, and non-USAGE EVENT status 2 must be ignored.
    let retryable = record_usage_row(&e, dispatched(), "shp_retry").await;
    mark_refused(&e.pool, &retryable, 6, "GATEWAY_ERROR: 502").await;

    let already = record_usage_row(&e, dispatched(), "shp_done").await;
    mark_refused(&e.pool, &already, 2, "[blocking] INVALID_ITEM: quantity").await;
    sqlx::query("UPDATE outbox_messages SET headers = jsonb_build_object($2::text, 'earlier') WHERE id = $1")
        .bind(&already)
        .bind(REFUSAL_COUNTED_KEY)
        .execute(&e.pool)
        .await
        .unwrap();

    sqlx::query(
        "INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id) \
         VALUES ('evt1', 'EVENT', '{}', 2, '[blocking] INVALID: x', 'acme')",
    )
    .execute(&e.pool)
    .await
    .unwrap();

    assert_eq!(e.meters.run_refusals_pass(&e.pool).await.unwrap(), 0);

    // Operator-skipped row that was already counted stays counted; newly skipped row is counted.
    let skipped = record_usage_row(&e, dispatched(), "shp_skip").await;
    mark_refused(
        &e.pool,
        &skipped,
        2,
        "[skipped by operator] METER_NOT_FOUND: no meter",
    )
    .await;
    assert_eq!(e.meters.run_refusals_pass(&e.pool).await.unwrap(), 1);
    assert_eq!(
        counter_value(
            &e.metrics,
            "fw_usage_refused_total",
            &[dispatched().code(), "METER_NOT_FOUND"]
        ),
        1.0
    );

    // Undeclared meter and unreadable payload / non-code message stay bounded.
    sqlx::query(
        "INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id) VALUES \
         ('u1', 'USAGE', '{\"meter\":\"orders:old:thing:counted\"}', 2, '[blocking] METER_NOT_FOUND: x', 'acme'), \
         ('u2', 'USAGE', 'not json', 2, '[blocking] marshal: json: cannot', NULL)",
    )
    .execute(&e.pool)
    .await
    .unwrap();
    assert_eq!(e.meters.run_refusals_pass(&e.pool).await.unwrap(), 2);
    assert_eq!(
        counter_value(
            &e.metrics,
            "fw_usage_refused_total",
            &[UNDECLARED_METER, "METER_NOT_FOUND"]
        ),
        1.0
    );
    assert_eq!(
        counter_value(
            &e.metrics,
            "fw_usage_refused_total",
            &[UNDECLARED_METER, UNKNOWN_CODE]
        ),
        1.0
    );
}

#[tokio::test]
async fn refusals_loop_caps_per_pass_oldest_first_and_is_safe_across_concurrent_replicas() {
    // 1. Batch cap (REFUSALS_PER_PASS = 200), oldest first.
    let e = new_env(EnvOpts::default()).await;
    let total = i32::try_from(REFUSALS_PER_PASS + 7).unwrap();
    sqlx::query(
        "INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id, created_at) \
         SELECT 'u' || lpad(g::text, 4, '0'), 'USAGE', '{\"meter\":\"orders:fulfilment:shipment:dispatched\"}', 2, '[blocking] INVALID_ITEM: x', 'acme', \
                $1::timestamptz + g * interval '1 second' \
           FROM generate_series(1, $2::int) g",
    )
    .bind(seroni_db::PgTimestamptz(test_now()))
    .bind(total)
    .execute(&e.pool)
    .await
    .unwrap();

    assert_eq!(
        e.meters.run_refusals_pass(&e.pool).await.unwrap(),
        REFUSALS_PER_PASS
    );
    let newest: String =
        sqlx::query_scalar("SELECT max(id) FROM outbox_messages WHERE headers -> $1 IS NOT NULL")
            .bind(REFUSAL_COUNTED_KEY)
            .fetch_one(&e.pool)
            .await
            .unwrap();
    assert_eq!(newest, format!("u{REFUSALS_PER_PASS:04}"));

    assert_eq!(e.meters.run_refusals_pass(&e.pool).await.unwrap(), 7);
    assert_eq!(
        counter_value(
            &e.metrics,
            "fw_usage_refused_total",
            &[dispatched().code(), "INVALID_ITEM"]
        ),
        f64::from(total)
    );

    // 2. Concurrent replicas count each row strictly once between them.
    let a = new_env(EnvOpts::default()).await;
    let b = new_env(EnvOpts {
        pool: Some(a.pool.clone()),
        ..EnvOpts::default()
    })
    .await;
    let rows_count = 150_i32;
    sqlx::query(
        "INSERT INTO outbox_messages (id, type, payload, status, error_message, client_id) \
         SELECT 'r' || g, 'USAGE', '{\"meter\":\"orders:fulfilment:shipment:dispatched\"}', 5, '[blocking] METER_NOT_OWNED: x', 'acme' \
           FROM generate_series(1, $1::int) g",
    )
    .bind(rows_count)
    .execute(&a.pool)
    .await
    .unwrap();

    let mut handles = Vec::new();
    for i in 0..8 {
        let meters = if i % 2 == 0 {
            a.meters.clone()
        } else {
            b.meters.clone()
        };
        let pool = a.pool.clone();
        handles.push(tokio::spawn(async move {
            let mut sum = 0usize;
            loop {
                let n = meters.run_refusals_pass(&pool).await.unwrap();
                if n == 0 {
                    break;
                }
                sum += n;
            }
            sum
        }));
    }
    let mut total_counted = 0usize;
    for h in handles {
        total_counted += h.await.unwrap();
    }
    assert_eq!(total_counted, usize::try_from(rows_count).unwrap());
    let metric_sum = counter_value(
        &a.metrics,
        "fw_usage_refused_total",
        &[dispatched().code(), "METER_NOT_OWNED"],
    ) + counter_value(
        &b.metrics,
        "fw_usage_refused_total",
        &[dispatched().code(), "METER_NOT_OWNED"],
    );
    assert_eq!(metric_sum, f64::from(rows_count));
}

#[tokio::test]
async fn refusals_loop_registered_only_for_platform_driver_with_positive_interval() {
    let platform_on = new_env(EnvOpts::default()).await;
    assert!(platform_on.has_refusals_loop);

    let platform_off = new_env(EnvOpts {
        env: vec![("METERING_REFUSALS_INTERVAL", "0s")],
        no_db: true,
        ..EnvOpts::default()
    })
    .await;
    assert!(!platform_off.has_refusals_loop);

    let log_env = new_env(EnvOpts {
        env: vec![("METERING_DRIVER", "log")],
        no_db: true,
        ..EnvOpts::default()
    })
    .await;
    assert!(!log_env.has_refusals_loop);
}
