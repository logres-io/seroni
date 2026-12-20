//! `conformance/outbox/outbox.json` and `conformance/migrations/outbox.json`, written by the Java
//! `OutboxConformanceTest`: the rows the outbox writer stores, byte for byte.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

mod common;

use std::fs;
use std::sync::Arc;

use jiff::Timestamp;
use serde::Serialize;
use serde_json::Value;
use seroni_conformance::json;
use seroni_core::{
    ApplicationCode, CausationId, ClientId, Context, CorrelationId, ExecutionId, FixedClock, Ids,
    PrincipalId, instant_serde, instant_text, parse_instant, tsid,
};
use seroni_db::{Db, migrations};
use seroni_usecase::push::DEFAULT_MAX_DATA_BYTES;
use seroni_usecase::{
    AuditData, AuditEntry, DispatchJob, DispatchKind, DispatchMode, DispatchQueue, DomainEvent,
    ErasedEvent, EventMetadata, EventType, JobType, OutboxItem, OutboxItemType, OutboxWriter, Push,
    Sink, migration_set,
};
use sqlx::PgPool;

#[derive(Serialize)]
struct Line {
    sku: String,
    quantity: i32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Placed {
    #[serde(skip)]
    meta: EventMetadata,
    order_id: String,
    customer: String,
    lines: Vec<Line>,
    total_cents: i64,
    note: Option<String>,
    /// Java's form, as Jackson writes an `Instant` (jiff's own serde form trims the fraction).
    #[serde(with = "instant_serde")]
    placed_at: Timestamp,
}

impl DomainEvent for Placed {
    const TYPE: EventType = EventType::of("shop:sales:order:placed");
    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Cancelled {
    #[serde(skip)]
    meta: EventMetadata,
    order_id: String,
    reason: String,
}

impl DomainEvent for Cancelled {
    const TYPE: EventType = EventType::of("shop:sales:order:cancelled");
    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

fn leak(s: &str) -> &'static str {
    Box::leak(s.to_owned().into_boxed_str())
}

fn s(v: &Value) -> String {
    v.as_str().unwrap().to_owned()
}

fn context(c: &Value) -> Context {
    let mut ctx = Context::new(ClientId::new(s(&c["client"])).unwrap())
        .with_correlation(CorrelationId::new(s(&c["correlation"])).unwrap());
    if let Some(p) = c["principal"].as_str() {
        ctx = ctx.with_principal(PrincipalId::new(p).unwrap());
    }
    if let Some(a) = c["application"].as_str() {
        ctx = ctx.with_application(ApplicationCode::new(a).unwrap());
    }
    if let Some(x) = c["causation"].as_str() {
        ctx = ctx.with_causation(CausationId::new(x).unwrap());
    }
    if let Some(x) = c["execution"].as_str() {
        ctx = ctx.with_execution(ExecutionId::new(x).unwrap());
    }
    ctx
}

fn event(ctx: &Context, now: Timestamp, e: &Value) -> Box<dyn ErasedEvent> {
    let mut meta = EventMetadata::new(
        s(&e["eventId"]),
        EventType::of(leak(e["type"].as_str().unwrap())),
        e["subjectId"].as_str().unwrap(),
        now,
        ctx,
    );
    if let Some(g) = e["messageGroup"].as_str() {
        meta = meta.with_message_group(g);
    }
    let f = &e["fields"];
    match e["kind"].as_str().unwrap() {
        "placed" => Box::new(Placed {
            meta,
            order_id: s(&f["orderId"]),
            customer: s(&f["customer"]),
            lines: f["lines"]
                .as_array()
                .unwrap()
                .iter()
                .map(|l| Line {
                    sku: s(&l["sku"]),
                    quantity: i32::try_from(l["quantity"].as_i64().unwrap()).unwrap(),
                })
                .collect(),
            total_cents: f["totalCents"].as_i64().unwrap(),
            note: f["note"].as_str().map(str::to_owned),
            placed_at: parse_instant(f["placedAt"].as_str().unwrap()).unwrap(),
        }),
        "cancelled" => Box::new(Cancelled {
            meta,
            order_id: s(&f["orderId"]),
            reason: s(&f["reason"]),
        }),
        other => panic!("unknown kind {other}"),
    }
}

/// The payload of every vector job whose payload is JSON, as a Rust type: a job made through a
/// declared job type carries one (write-path contract section 7b). Empty members are left out, so
/// the vector's `{}` is the default.
#[derive(Debug, Default, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VectorJobData {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    invoice_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    amounts: Option<Vec<i32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    order_id: Option<String>,
}

fn dispatch_job(j: &Value) -> Result<DispatchJob, String> {
    dispatch_job_via(j, false)
}

/// The vector job through the string builder, or, with `via_job_type` and a JSON payload, through
/// a job type declared for its code with [`VectorJobData`] as the payload.
fn dispatch_job_via(j: &Value, via_job_type: bool) -> Result<DispatchJob, String> {
    let code = j["code"].as_str().unwrap();
    let target = j["targetUrl"].as_str().unwrap();
    let typed = via_job_type && j["payloadText"].is_null();
    let mut b = if typed {
        // a vector code is a run-time value, so the job type is declared with the checked
        // constructor the leaked literal allows; a refused code is the vector's error
        let code: &'static str = Box::leak(code.to_owned().into_boxed_str());
        let data: VectorJobData = if j["jsonPayload"].is_null() {
            VectorJobData::default()
        } else {
            serde_json::from_value(j["jsonPayload"].clone()).unwrap()
        };
        JobType::<VectorJobData>::try_of(code)
            .map_err(|e| e.to_string())?
            .job(target, &data)
    } else {
        DispatchJob::builder(code, target)
    };
    let opt = |k: &str| j[k].as_str();
    if let Some(v) = opt("id") {
        b = b.id(v);
    }
    if let Some(v) = opt("kind") {
        b = b.kind(if v == "EVENT" {
            DispatchKind::Event
        } else {
            DispatchKind::Task
        });
    }
    if let Some(v) = opt("source") {
        b = b.source(v);
    }
    if let Some(v) = opt("subject") {
        b = b.subject(v);
    }
    if !typed && !j["jsonPayload"].is_null() {
        b = b.json_payload(&j["jsonPayload"]);
    }
    if let Some(v) = opt("payloadText") {
        b = b.payload(v, j["contentType"].as_str().unwrap());
    }
    if let Some(v) = j["dataOnly"].as_bool() {
        b = b.data_only(v);
    }
    if let Some(v) = opt("externalId") {
        b = b.external_id(v);
    }
    if let Some(v) = opt("eventId") {
        b = b.event_id(v);
    }
    if let Some(v) = opt("platformClientId") {
        b = b.platform_client_id(v);
    }
    if let Some(v) = opt("subscriptionId") {
        b = b.subscription_id(v);
    }
    if let Some(v) = opt("serviceAccountId") {
        b = b.service_account_id(v);
    }
    if let Some(v) = opt("dispatchPoolId") {
        b = b.dispatch_pool_id(v);
    }
    if let Some(v) = opt("messageGroup") {
        b = b.message_group(v);
    }
    if let Some(v) = opt("mode") {
        b = b.mode(match v {
            "IMMEDIATE" => DispatchMode::Immediate,
            "NEXT_ON_ERROR" => DispatchMode::NextOnError,
            _ => DispatchMode::BlockOnError,
        });
    }
    let int = |k: &str| j[k].as_i64().map(|n| i32::try_from(n).unwrap());
    if let Some(v) = int("sequence") {
        b = b.sequence(v);
    }
    if let Some(v) = int("timeoutSeconds") {
        b = b.timeout_seconds(v);
    }
    if let Some(v) = int("maxRetries") {
        b = b.max_retries(v);
    }
    if let Some(pairs) = j["metadata"].as_array() {
        for p in pairs {
            b = b.metadata(p[0].as_str().unwrap(), p[1].as_str().unwrap());
        }
    }
    if let Some(v) = opt("queue") {
        b = b.queue(if v == "HIGH_PRIORITY" {
            DispatchQueue::HighPriority
        } else {
            DispatchQueue::Default
        });
    }
    if let Some(v) = opt("descriptor") {
        b = b.descriptor(v);
    }
    if let Some(v) = opt("connectionId") {
        b = b.connection_id(v);
    }
    if let Some(v) = opt("idempotencyKey") {
        b = b.idempotency_key(v);
    }
    if let Some(v) = opt("scheduledFor") {
        b = b.scheduled_for(parse_instant(v).unwrap());
    }
    if let Some(v) = opt("expiresAt") {
        b = b.expires_at(parse_instant(v).unwrap());
    }
    b.build().map_err(|e| e.to_string())
}

fn audit(ctx: &Context, now: Timestamp, a: &Value) -> AuditEntry {
    AuditEntry {
        entity_type: s(&a["entityType"]),
        entity_id: s(&a["entityId"]),
        operation: s(&a["operation"]),
        data: a["data"].as_object().map(|d| {
            d.iter().fold(AuditData::new(), |acc, (k, v)| {
                acc.with(k.clone(), v.clone())
            })
        }),
        principal_id: ctx.principal().map(|p| p.as_str().to_owned()),
        performed_at: now,
        source: s(&a["source"]),
        correlation_id: ctx.correlation().as_str().to_owned(),
        application_code: ctx.application().map(|x| x.as_str().to_owned()),
        client: ctx.client().clone(),
    }
}

const UTC: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'";

async fn rows(pool: &PgPool) -> Vec<Value> {
    let sql = format!(
        "SELECT id, type, message_group, status::int, retry_count::int, client_id, payload_size, headers::text, error_message, \
         to_char(created_at AT TIME ZONE 'UTC', {UTC}), to_char(updated_at AT TIME ZONE 'UTC', {UTC}), payload \
         FROM outbox_messages ORDER BY ctid"
    );
    #[expect(clippy::type_complexity, reason = "one row of the outbox table")]
    let rows: Vec<(
        String,
        String,
        Option<String>,
        i32,
        i32,
        Option<String>,
        Option<i32>,
        Option<String>,
        Option<String>,
        String,
        String,
        String,
    )> = sqlx::query_as(&sql).fetch_all(pool).await.unwrap();
    rows.into_iter()
        .map(|(id, kind, group, status, retry, client, size, headers, error, created, updated, payload)| {
            if kind == "AUDIT_LOG" {
                assert!(tsid::is_valid(&id), "the audit row's id is a TSID: {id}");
            }
            let mut parsed: Value = serde_json::from_str(&payload).unwrap();
            for nested in ["data", "operationData"] {
                if let Some(text) = parsed[nested].as_str() {
                    parsed[nested] = serde_json::from_str(text).unwrap();
                }
            }
            serde_json::json!({
                "id": if kind == "AUDIT_LOG" { "<tsid>".to_owned() } else { id },
                "type": kind, "message_group": group, "status": status, "retry_count": retry, "client_id": client,
                "payload_size": size, "headers": headers, "error_message": error, "created_at": created, "updated_at": updated,
                "payload": parsed, "payloadText": payload,
            })
        })
        .collect()
}

#[tokio::test]
async fn rows_match_java_byte_for_byte() {
    check_rows("outbox/outbox.json", false).await;
}

/// The same vector with every job whose payload is JSON made through a declared job type
/// (`JobType::job`; write-path contract section 7b): the rows are the vector's, byte for byte.
#[tokio::test]
async fn rows_match_java_byte_for_byte_through_job_types() {
    check_rows("outbox/outbox.json", true).await;
}

async fn check_rows(file: &str, via_job_types: bool) {
    let doc = json(file);
    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let pool = common::fresh().await;
        migrations::apply("main", &pool, &[migration_set()])
            .await
            .unwrap();
        let now = parse_instant(case["now"].as_str().unwrap()).unwrap();
        let ctx = context(&case["context"]);
        let events: Vec<Box<dyn ErasedEvent>> = case["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| event(&ctx, now, e))
            .collect();
        let refs: Vec<&dyn ErasedEvent> = events.iter().map(AsRef::as_ref).collect();
        let jobs: Vec<DispatchJob> = case["dispatchJobs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|j| dispatch_job_via(j, via_job_types).unwrap())
            .collect();
        let entry = audit(&ctx, now, &case["audit"]);
        let clock = Arc::new(FixedClock::at(now));
        let writer = OutboxWriter::new(Ids::new(clock.clone()), clock);
        let db = Db::from_pool("main", pool.clone(), true);
        let mut tx = db.begin_read_committed().await.unwrap();
        writer.write_events(&mut tx, &ctx, &refs).await.unwrap();
        if !jobs.is_empty() {
            writer
                .write_dispatch_jobs(&mut tx, &ctx, &jobs)
                .await
                .unwrap();
        }
        writer.write_audit(&mut tx, &entry).await.unwrap();
        tx.commit().await.unwrap();
        let got = rows(&pool).await;
        let expected = case["rows"].as_array().unwrap();
        assert_eq!(got.len(), expected.len(), "{name}");
        for (g, e) in got.iter().zip(expected) {
            assert_eq!(g["payloadText"], e["payloadText"], "{name}: payload bytes");
            assert_eq!(g, e, "{name}");
        }
    }
}

/// The instants in the vectors as Java wrote them, on their own: an audit row's `performedAt` is the
/// case's `now` through `instant_text` (whole seconds, `.123`, `.500` for a `now` of `.5`), an
/// event's `placedAt` is its value through `instant_serde` (`.123`, `.000123`). The rows' `created_at`
/// and `updated_at` (to microseconds, from the database) are compared in the test above.
#[test]
fn instants_are_written_as_java_wrote_them() {
    #[derive(Serialize)]
    struct Field(#[serde(with = "instant_serde")] Timestamp);

    let mut audit = Vec::new();
    let mut data = Vec::new();
    for case in json("outbox/outbox.json")["cases"].as_array().unwrap() {
        let now = parse_instant(case["now"].as_str().unwrap()).unwrap();
        for row in case["rows"].as_array().unwrap() {
            let payload: Value =
                serde_json::from_str(row["payloadText"].as_str().unwrap()).unwrap();
            if let Some(at) = payload["performedAt"].as_str() {
                assert_eq!(instant_text(now), at, "{}", case["name"]);
                audit.push(at.to_owned());
            }
            if let Some(event) = payload["data"].as_str() {
                let event: Value = serde_json::from_str(event).unwrap();
                if let Some(at) = event["placedAt"].as_str() {
                    let written = serde_json::to_value(Field(parse_instant(at).unwrap())).unwrap();
                    assert_eq!(written, at, "{}", case["name"]);
                    data.push(at.to_owned());
                }
            }
        }
    }
    assert_eq!(
        audit,
        [
            "2026-10-08T10:15:30.123Z",
            "2026-10-08T10:15:30Z",
            "2026-10-08T10:15:31.500Z",
            "2026-10-08T10:15:32Z"
        ]
    );
    assert_eq!(
        data,
        ["2026-10-08T10:15:30.123Z", "2026-10-08T10:15:30.000123Z"]
    );
}

#[test]
fn the_insert_statement_is_the_shared_bytes() {
    assert_eq!(
        seroni_usecase::INSERT_SQL,
        seroni_conformance::text("sql/outbox/insert.sql")
    );
}

#[test]
fn invalid_dispatch_jobs_are_refused_with_the_java_messages() {
    for case in json("outbox/outbox.json")["invalidDispatchJobs"]
        .as_array()
        .unwrap()
    {
        let got = dispatch_job(case).err();
        assert_eq!(got.as_deref(), case["error"].as_str(), "{case}");
    }
}

#[tokio::test]
async fn a_rust_run_writes_the_java_outbox_history_rows() {
    let pool = common::fresh().await;
    migrations::apply("main", &pool, &[migration_set()])
        .await
        .unwrap();
    assert_eq!(
        common::history(&pool).await,
        common::vector_rows("migrations/outbox.json")
    );
}

#[tokio::test]
async fn an_outbox_migrated_by_java_is_accepted() {
    common::java_migrated_database(&[(migration_set(), "migrations/outbox.json")]).await;
}

#[test]
fn the_outbox_migration_is_the_java_file() {
    let set = migration_set();
    for f in set.files() {
        let java = fs::read(seroni_conformance::root().join(format!(
            "../java/seroni-data/src/main/resources/db/migration/outbox/{}",
            f.name()
        )))
        .unwrap();
        assert_eq!(f.bytes(), java.as_slice(), "{}", f.name());
    }
}

fn push_from_vector(p: &Value) -> Push {
    let topic = p["topic"].as_str().unwrap_or_default();
    let typ = p["type"].as_str().unwrap_or_default();
    let mut push = if let Some(raw) = p["dataText"].as_str() {
        Push::from_json_text(topic, typ, raw)
    } else if let Some(pad) = p["padBytes"].as_u64() {
        let pad_len = usize::try_from(pad).unwrap();
        let body = format!("{{\"p\":\"{}\"}}", "x".repeat(pad_len));
        Push::from_json_text(topic, typ, &body)
    } else {
        Push::new(topic, typ, &p["data"])
    };
    if let Some(id) = p["id"].as_str() {
        push = push.with_id(id);
    }
    if let Some(code) = p["clientCode"].as_str() {
        push = push.with_client_code(code);
    }
    if let Some(group) = p["messageGroup"].as_str() {
        push = push.with_message_group(group);
    }
    if p["ungrouped"].as_bool().unwrap_or(false) {
        push = push.ungrouped();
    }
    push
}

#[tokio::test]
async fn push_outbox_rows_match_byte_for_byte() {
    let doc = json("outbox/outbox-push.json");
    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let pool = common::fresh().await;
        migrations::apply("main", &pool, &[migration_set()])
            .await
            .unwrap();
        let now: Timestamp = case["now"].as_str().unwrap().parse().unwrap();
        let ctx = context(&case["context"]);
        let events: Vec<Box<dyn ErasedEvent>> = case["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| event(&ctx, now, e))
            .collect();
        let refs: Vec<&dyn ErasedEvent> = events.iter().map(AsRef::as_ref).collect();
        let pushes: Vec<Push> = case["pushes"]
            .as_array()
            .unwrap()
            .iter()
            .map(push_from_vector)
            .collect();
        for p in &pushes {
            p.validate(DEFAULT_MAX_DATA_BYTES).unwrap();
        }
        let entry = audit(&ctx, now, &case["audit"]);
        let clock = Arc::new(FixedClock::at(now));
        let writer = OutboxWriter::new(Ids::new(clock.clone()), clock);
        let db = Db::from_pool("main", pool.clone(), true);
        let mut tx = db.begin_read_committed().await.unwrap();
        writer.write_events(&mut tx, &ctx, &refs).await.unwrap();
        writer.write_pushes(&mut tx, &ctx, &pushes).await.unwrap();
        writer.write_audit(&mut tx, &entry).await.unwrap();
        tx.commit().await.unwrap();
        let got = rows(&pool).await;
        let expected = case["rows"].as_array().unwrap();
        assert_eq!(got.len(), expected.len(), "{name}");
        for (g, e) in got.iter().zip(expected) {
            assert_eq!(g["payloadText"], e["payloadText"], "{name}: payload bytes");
            assert_eq!(g, e, "{name}");
        }
    }
}

#[test]
fn invalid_pushes_are_refused_with_expected_codes() {
    for case in json("outbox/outbox-push.json")["invalidPushes"]
        .as_array()
        .unwrap()
    {
        let push = push_from_vector(case);
        let err = push
            .validate(DEFAULT_MAX_DATA_BYTES)
            .expect_err(&format!("expected failure for {case}"));
        assert_eq!(err.reason, case["code"].as_str().unwrap(), "{case}");
    }
}

#[tokio::test]
async fn timer_outbox_rows_match_java_byte_for_byte() {
    check_rows("outbox/outbox-timers.json", false).await;
}

/// The timers vector through job types, as [`rows_match_java_byte_for_byte_through_job_types`].
#[tokio::test]
async fn timer_outbox_rows_match_java_byte_for_byte_through_job_types() {
    check_rows("outbox/outbox-timers.json", true).await;
}

#[test]
fn invalid_timer_dispatch_jobs_are_refused_with_the_java_messages() {
    for case in json("outbox/outbox-timers.json")["invalidDispatchJobs"]
        .as_array()
        .unwrap()
    {
        let got = dispatch_job(case).err();
        assert_eq!(got.as_deref(), case["error"].as_str(), "{case}");
    }
}

#[tokio::test]
async fn usage_outbox_items_roundtrip_via_write_item() {
    let doc = json("outbox/outbox-usage.json");
    for case in doc["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let pool = common::fresh().await;
        migrations::apply("main", &pool, &[migration_set()])
            .await
            .unwrap();
        let now = parse_instant(case["now"].as_str().unwrap()).unwrap();
        let writer_client = case["writerClientCode"].as_str().unwrap();
        let ctx = Context::new(ClientId::new(writer_client).unwrap());
        let expected_row = &case["row"];
        let mut item = OutboxItem::new(
            OutboxItemType::Usage,
            expected_row["id"].as_str().unwrap(),
            expected_row["payload"].as_str().unwrap(),
        );
        if let Some(group) = expected_row["messageGroup"].as_str() {
            item = item.with_message_group(group);
        }
        let clock = Arc::new(FixedClock::at(now));
        let writer = OutboxWriter::new(Ids::new(clock.clone()), clock);
        let db = Db::from_pool("main", pool.clone(), true);
        let mut tx = db.begin_read_committed().await.unwrap();
        writer.write_item(&mut tx, &ctx, &item).await.unwrap();
        tx.commit().await.unwrap();

        let got = rows(&pool).await;
        assert_eq!(got.len(), 1, "{name}");
        assert_eq!(got[0]["id"], expected_row["id"], "{name}: id");
        assert_eq!(got[0]["type"], expected_row["type"], "{name}: type");
        assert_eq!(
            got[0]["message_group"], expected_row["messageGroup"],
            "{name}: messageGroup"
        );
        assert_eq!(
            got[0]["payloadText"], expected_row["payload"],
            "{name}: payload"
        );
        assert_eq!(got[0]["client_id"], writer_client, "{name}: client_id");
    }
}
