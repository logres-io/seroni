//! Unit and PostgreSQL integration tests for `seroni-metering`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::atomic::{AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::routing::post;
use jiff::{SignedDuration, Timestamp};
use serde::Serialize;
use serde_json::{Value, json};
use seroni_core::config::Environment;
use seroni_core::metrics::Metrics;
use seroni_core::{
    AppBuilder, AppName, Boot, ClientId, Clock, Context, CorrelationId, ManualClock, Secret,
    ServiceError, parse_instant,
};
use seroni_db::{Db, DbError, Reader, Tx, migrations};
use seroni_metering::testing::{TestMeteringPlatform, recorded};
use seroni_metering::{
    CheckAnswer, CheckQuestion, CheckReply, HttpMeteringPlatform, MAX_DESCRIPTION_LENGTH,
    MAX_NAME_LENGTH, MAX_QUANTITY, Meter, MeterDefinition, MeteringDriver, MeteringError,
    MeteringModule, MeteringPlatform, Meters, PlatformCheckError, QuotaWindow, RecordOptions,
    RemainingLimit, SYNC_CATEGORY, UNKNOWN_CODE, WhenUnavailable, extract_refusal_code,
    is_valid_meter_code, is_valid_unit, meter_definitions,
};
use seroni_usecase::{
    Aggregate, Authorized, ConflictPolicy, DomainEvent, ErrorCode, EventMetadata, EventType, Fresh,
    Grant, Loaded, Plan, Repository, UseCase, UseCaseError, UseCaseName, UseCases, Valid, Version,
    VersionCheck, migration_set as outbox_migrations,
};
use sqlx::PgPool;
use tempfile::tempdir;
use tokio::net::TcpListener;

fn now() -> Timestamp {
    parse_instant("2026-12-04T10:15:30.120Z").unwrap()
}

fn dispatched_meter() -> Meter {
    Meter::new(
        "orders:fulfilment:shipment:dispatched",
        "count",
        "Shipments dispatched",
        "One per shipment handed to a carrier.",
    )
}

fn rendered_meter() -> Meter {
    Meter::new(
        "orders:documents:document:pages-rendered",
        "pages",
        "Pages rendered",
        "",
    )
}

async fn fresh_outbox_pool() -> PgPool {
    let db = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let pool = PgPool::connect(&db.url).await.unwrap();
    migrations::apply("main", &pool, &[outbox_migrations()])
        .await
        .unwrap();
    pool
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

#[test]
fn meter_code_and_unit_validation_rules() {
    assert!(is_valid_meter_code("orders:fulfilment:shipment:dispatched"));
    assert!(is_valid_meter_code("a:b:c:d"));
    assert!(is_valid_meter_code("app-1:sub-2:agg-3:meter-4"));

    assert!(!is_valid_meter_code(""));
    assert!(!is_valid_meter_code("orders:fulfilment:shipment"));
    assert!(!is_valid_meter_code("orders:fulfilment:shipment:a:b"));
    assert!(!is_valid_meter_code(
        "orders:Fulfilment:shipment:dispatched"
    ));
    assert!(!is_valid_meter_code(
        "orders:fulfilment:1shipment:dispatched"
    ));
    assert!(!is_valid_meter_code(
        "orders:fulfilment:ship_ment:dispatched"
    ));
    assert!(!is_valid_meter_code(&format!("a:b:c:{}", "x".repeat(250))));

    assert!(is_valid_unit("count"));
    assert!(is_valid_unit("bytes"));
    assert!(is_valid_unit("a"));
    assert!(is_valid_unit(&format!("a{}", "0".repeat(31))));

    assert!(!is_valid_unit(""));
    assert!(!is_valid_unit("Bytes"));
    assert!(!is_valid_unit("1count"));
    assert!(!is_valid_unit("byte_count"));
    assert!(!is_valid_unit(&format!("a{}", "0".repeat(32))));

    let bad_name = Meter::new(
        "orders:a:b:c",
        "count",
        "x".repeat(MAX_NAME_LENGTH + 1),
        "x".repeat(MAX_DESCRIPTION_LENGTH + 1),
    );
    let probs = bad_name.problems(Some("orders"));
    assert_eq!(probs.len(), 2, "{probs:?}");
    assert!(probs[0].contains("name is 1 to 100"));
    assert!(probs[1].contains("description is at most 1000"));
}

#[test]
fn meter_definitions_returns_meters_category_in_order() {
    let meters = [rendered_meter(), dispatched_meter()];
    let sync = meter_definitions(&meters);
    assert_eq!(sync.category, SYNC_CATEGORY);
    assert_eq!(sync.category, "METERS");
    assert!(!sync.is_empty());
    assert_eq!(
        sync.meters,
        vec![
            MeterDefinition {
                code: "orders:documents:document:pages-rendered".to_owned(),
                name: "Pages rendered".to_owned(),
                description: String::new(),
                unit: "pages".to_owned(),
            },
            MeterDefinition {
                code: "orders:fulfilment:shipment:dispatched".to_owned(),
                name: "Shipments dispatched".to_owned(),
                description: "One per shipment handed to a carrier.".to_owned(),
                unit: "count".to_owned(),
            },
        ]
    );
    assert!(meter_definitions(&[]).is_empty());
}

#[test]
fn refusal_code_extraction_matches_processor_markers() {
    let long_64 = "A".repeat(64);
    let long_65 = "A".repeat(65);
    let cases = [
        (
            "[blocking] METER_NOT_FOUND: no meter orders:fulfilment:shipment:dispatched",
            "METER_NOT_FOUND",
        ),
        (
            "[blocking] CLIENT_FORBIDDEN: the application does not serve the client",
            "CLIENT_FORBIDDEN",
        ),
        (
            "[skipped by operator] INVALID_ITEM: quantity",
            "INVALID_ITEM",
        ),
        (
            "[skipped by operator] [skipped before upgrade] METER_NOT_OWNED: x",
            "METER_NOT_OWNED",
        ),
        (
            "[blocking] PAYLOAD_TOO_LARGE: the item (9 bytes as sent) is larger",
            "PAYLOAD_TOO_LARGE",
        ),
        (
            "[blocking] SKIPPED: the platform did not store this item",
            "SKIPPED",
        ),
        ("METER_NOT_FOUND: without a marker", "METER_NOT_FOUND"),
        ("[blocking] marshal: json: unsupported value", UNKNOWN_CODE),
        ("[blocking] ", UNKNOWN_CODE),
        ("", UNKNOWN_CODE),
        ("[blocking] METER_NOT_FOUND without a colon", UNKNOWN_CODE),
        ("[blocking] Meter_Not_Found: mixed case", UNKNOWN_CODE),
    ];
    for (msg, want) in cases {
        assert_eq!(extract_refusal_code(msg), want, "message={msg:?}");
    }
    assert_eq!(
        extract_refusal_code(&format!("[blocking] {long_64}: ok")),
        long_64
    );
    assert_eq!(
        extract_refusal_code(&format!("[blocking] {long_65}: too long")),
        UNKNOWN_CODE
    );
}

#[tokio::test]
async fn http_metering_platform_calls_usage_check_endpoint() {
    #[derive(Clone)]
    struct MockState {
        next: Arc<Mutex<(StatusCode, Value)>>,
        seen_auth: Arc<Mutex<Option<String>>>,
        seen_body: Arc<Mutex<Option<CheckQuestion>>>,
    }

    let state = MockState {
        next: Arc::new(Mutex::new((StatusCode::OK, json!({"outcome": "ALLOWED"})))),
        seen_auth: Arc::new(Mutex::new(None)),
        seen_body: Arc::new(Mutex::new(None)),
    };

    let router = Router::new()
        .route(
            "/api/usage/check",
            post(
                |State(st): State<MockState>, headers: HeaderMap, body: Bytes| async move {
                    *st.seen_auth.lock().unwrap() = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned);
                    let parsed: CheckQuestion = serde_json::from_slice(&body).unwrap();
                    *st.seen_body.lock().unwrap() = Some(parsed);
                    let (status, payload) = st.next.lock().unwrap().clone();
                    (
                        status,
                        [(header::CONTENT_TYPE, "application/json")],
                        serde_json::to_string(&payload).unwrap(),
                    )
                },
            ),
        )
        .with_state(state.clone());

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, router).await);
    });

    let client = HttpMeteringPlatform::new(
        "orders",
        format!("http://{addr}"),
        Some(Secret::new("tok-123")),
    )
    .unwrap();
    assert_eq!(client.application(), "orders");
    assert!(client.enabled());

    let q = CheckQuestion {
        meter: "orders:fulfilment:shipment:dispatched".to_owned(),
        quantity: 3,
        client_code: "acme".to_owned(),
    };

    // 1. Unlimited ALLOWED
    let reply = client.check(&q, Duration::from_secs(2)).await.unwrap();
    assert_eq!(reply, CheckReply::unlimited());
    assert_eq!(
        state.seen_auth.lock().unwrap().as_deref(),
        Some("Bearer tok-123")
    );
    assert_eq!(state.seen_body.lock().unwrap().as_ref(), Some(&q));

    // 2. Limited ALLOWED
    *state.next.lock().unwrap() = (
        StatusCode::OK,
        json!({
            "outcome": "ALLOWED",
            "remaining": 42,
            "window": "MONTH",
            "windowEndsAt": "2027-01-01T00:00:00Z"
        }),
    );
    let reply = client.check(&q, Duration::from_secs(2)).await.unwrap();
    assert_eq!(
        reply,
        CheckReply::allowed(
            42,
            QuotaWindow::Month,
            parse_instant("2027-01-01T00:00:00Z").unwrap()
        )
    );

    // 3. EXCEEDED
    *state.next.lock().unwrap() = (
        StatusCode::OK,
        json!({
            "outcome": "EXCEEDED",
            "quota": 100,
            "used": 99,
            "window": "DAY",
            "windowEndsAt": "2026-12-05T00:00:00Z"
        }),
    );
    let reply = client.check(&q, Duration::from_secs(2)).await.unwrap();
    assert_eq!(
        reply,
        CheckReply::exceeded(
            100,
            99,
            QuotaWindow::Day,
            parse_instant("2026-12-05T00:00:00Z").unwrap()
        )
    );

    // 4. 404 METER_NOT_FOUND -> Refused
    *state.next.lock().unwrap() = (
        StatusCode::NOT_FOUND,
        json!({"error": "METER_NOT_FOUND", "message": "not found"}),
    );
    let err = client.check(&q, Duration::from_secs(2)).await.unwrap_err();
    assert_eq!(
        err,
        PlatformCheckError::Refused {
            status: 404,
            code: "METER_NOT_FOUND".to_owned(),
        }
    );

    // 5. 500 -> Unavailable
    *state.next.lock().unwrap() = (
        StatusCode::INTERNAL_SERVER_ERROR,
        json!({"error": "INTERNAL"}),
    );
    let err = client.check(&q, Duration::from_secs(2)).await.unwrap_err();
    assert!(matches!(err, PlatformCheckError::Unavailable(_)), "{err:?}");

    // 6. Malformed answer (missing window on EXCEEDED) -> Unavailable
    *state.next.lock().unwrap() = (
        StatusCode::OK,
        json!({"outcome": "EXCEEDED", "quota": 10, "used": 10}),
    );
    let err = client.check(&q, Duration::from_secs(2)).await.unwrap_err();
    assert!(matches!(err, PlatformCheckError::Unavailable(_)), "{err:?}");

    server.abort();
}

// ---- UseCase + PostgreSQL integration tests -------------------------------------------------

#[derive(Debug, Clone)]
struct Shipment {
    id: String,
    note: String,
}

impl Aggregate for Shipment {
    type Id = String;
    fn entity_type() -> &'static str {
        "Shipment"
    }
    fn id(&self) -> &Self::Id {
        &self.id
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ShipmentDispatched {
    #[serde(skip)]
    meta: EventMetadata,
    shipment_id: String,
}

impl DomainEvent for ShipmentDispatched {
    const TYPE: EventType = EventType::of("orders:fulfilment:shipment:dispatched");
    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct ShipmentRepo {
    fail_insert: bool,
}

impl Repository<Shipment> for ShipmentRepo {
    async fn find(
        &self,
        db: &Reader<'_>,
        client: &ClientId,
        id: &String,
    ) -> Result<Option<Loaded<Shipment>>, DbError> {
        let row: Option<(String, i64)> =
            sqlx::query_as("SELECT note, version FROM shipments WHERE id = $1 AND client_id = $2")
                .bind(id)
                .bind(client.as_str())
                .fetch_optional(&mut *db.conn().await?)
                .await?;
        Ok(row.map(|(note, version)| {
            Loaded::new(
                client.clone(),
                Version::stored(version).unwrap(),
                Shipment {
                    id: id.clone(),
                    note,
                },
            )
        }))
    }

    async fn insert(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        aggregate: &Shipment,
    ) -> Result<(), DbError> {
        if self.fail_insert {
            return Err(DbError::Protocol("simulated disk full".to_owned()));
        }
        sqlx::query("INSERT INTO shipments (id, client_id, note, version) VALUES ($1, $2, $3, 1)")
            .bind(&aggregate.id)
            .bind(client.as_str())
            .bind(&aggregate.note)
            .execute(tx.conn())
            .await?;
        Ok(())
    }

    async fn update(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        aggregate: &Shipment,
        version: VersionCheck,
    ) -> Result<u64, DbError> {
        let res = sqlx::query(
            "UPDATE shipments SET note = $1, version = $2 WHERE id = $3 AND client_id = $4 AND version = $5",
        )
        .bind(&aggregate.note)
        .bind(version.next.get())
        .bind(&aggregate.id)
        .bind(client.as_str())
        .bind(version.expected.get())
        .execute(tx.conn())
        .await?;
        Ok(res.rows_affected())
    }

    async fn delete(
        &self,
        _tx: &mut Tx,
        _client: &ClientId,
        _aggregate: &Shipment,
        _version: VersionCheck,
    ) -> Result<u64, DbError> {
        Ok(0)
    }
}

async fn create_shipments_table(pool: &PgPool) {
    sqlx::query(
        "CREATE TABLE shipments (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, note TEXT NOT NULL, version BIGINT NOT NULL)",
    )
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn record_commits_atomically_rolls_back_on_error_and_counts_once_on_retry() {
    let pool = fresh_outbox_pool().await;
    create_shipments_table(&pool).await;
    let db = Db::from_pool("main", pool.clone(), false);

    let clock = Arc::new(ManualClock::starting_at(now()));
    let cfg_dir = tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("orders"))
        .config_dir(cfg_dir.path())
        .clock(clock.clone())
        .seeded_ids(42)
        .environment(Environment::from_pairs([("APP_ENV", "test")]));
    let declared = app.module(MeteringModule::new([dispatched_meter(), rendered_meter()]));
    let configured = app.configure().await.unwrap();

    let platform = Arc::new(TestMeteringPlatform::new("orders"));
    let meters_slot = Arc::new(Mutex::new(None));
    let metrics_slot = Arc::new(Mutex::new(None));
    let runner_slot = Arc::new(Mutex::new(None));

    let m_slot = Arc::clone(&meters_slot);
    let met_slot = Arc::clone(&metrics_slot);
    let r_slot = Arc::clone(&runner_slot);
    let db_for_build = db.clone();
    let plat_for_build = Arc::clone(&platform);

    let _built = configured
        .build(async move |boot: &mut Boot| {
            let meters = Meters::builder(boot, &declared)
                .platform(plat_for_build)
                .db(&db_for_build)
                .build()?;
            let runner = UseCases::new(
                db_for_build,
                boot.clock(),
                boot.ids().clone(),
                boot.metrics(),
            )
            .unwrap();
            *m_slot.lock().unwrap() = Some(meters);
            *met_slot.lock().unwrap() = Some(boot.metrics().clone());
            *r_slot.lock().unwrap() = Some(runner);
            Ok(())
        })
        .await
        .unwrap();

    let meters = meters_slot.lock().unwrap().take().unwrap();
    let metrics = metrics_slot.lock().unwrap().take().unwrap();
    let runner = runner_slot.lock().unwrap().take().unwrap();
    let cx = Context::new(ClientId::new("acme").unwrap())
        .with_correlation(CorrelationId::new("corr-1").unwrap());

    // 1. Atomic commit with aggregate insert + two usage records.
    struct DispatchUc {
        meters: Meters,
        repo: ShipmentRepo,
        clock: Arc<ManualClock>,
    }

    impl UseCase for DispatchUc {
        const NAME: UseCaseName = UseCaseName::of("dispatch-shipment");
        type Command = String;
        type Event = ShipmentDispatched;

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
            let rec1 = self
                .meters
                .record(
                    ctx,
                    &dispatched_meter(),
                    1,
                    RecordOptions::with_reference(cmd.as_str()),
                )
                .map_err(|_| UseCaseError::internal(ErrorCode::of("EXECUTE")))?;
            let rec2 = self
                .meters
                .record(ctx, &rendered_meter(), 12, RecordOptions::default())
                .map_err(|_| UseCaseError::internal(ErrorCode::of("EXECUTE")))?;
            let ev = ShipmentDispatched {
                meta: EventMetadata::new(
                    "ev_1",
                    ShipmentDispatched::TYPE,
                    cmd.as_str(),
                    self.clock.now(),
                    ctx,
                ),
                shipment_id: (*cmd).clone(),
            };
            let fresh = Fresh::new(
                ctx,
                Shipment {
                    id: (*cmd).clone(),
                    note: "dispatched".to_owned(),
                },
            );
            Ok(Plan::save(fresh, &self.repo, ev)
                .and_step(rec1)
                .and_step(rec2))
        }
    }

    let ok_uc = DispatchUc {
        meters: meters.clone(),
        repo: ShipmentRepo { fail_insert: false },
        clock: Arc::clone(&clock),
    };
    runner.run(&ok_uc, &cx, "shp_1".to_owned()).await.unwrap();

    let rows = recorded(&pool).await.unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].meter, dispatched_meter().code());
    assert_eq!(rows[0].quantity, 1);
    assert_eq!(rows[0].occurred_at, now());
    assert_eq!(rows[0].client_code, "acme");
    assert_eq!(rows[0].client_id, "acme");
    assert_eq!(rows[0].correlation_id, "corr-1");
    assert_eq!(rows[0].reference.as_deref(), Some("shp_1"));
    assert_eq!(rows[0].id.len(), 13);
    assert_eq!(
        rows[0].payload,
        format!(
            r#"{{"id":"{}","meter":"orders:fulfilment:shipment:dispatched","quantity":1,"occurredAt":"2026-12-04T10:15:30.120Z","clientCode":"acme","correlationId":"corr-1","reference":"shp_1"}}"#,
            rows[0].id
        )
    );
    assert_eq!(rows[1].meter, rendered_meter().code());
    assert_eq!(rows[1].quantity, 12);
    assert_eq!(rows[1].reference, None);
    assert!(rows[1].payload.ends_with(r#""correlationId":"corr-1"}"#));
    assert_eq!(
        counter_value(
            &metrics,
            "fw_usage_recorded_total",
            &[dispatched_meter().code()]
        ),
        1.0
    );
    assert_eq!(
        counter_value(
            &metrics,
            "fw_usage_recorded_total",
            &[rendered_meter().code()]
        ),
        1.0
    );

    // 2. Rollback on persist failure writes no USAGE row and increments no counter.
    let fail_uc = DispatchUc {
        meters: meters.clone(),
        repo: ShipmentRepo { fail_insert: true },
        clock: Arc::clone(&clock),
    };
    let err = runner
        .run(&fail_uc, &cx, "shp_fail".to_owned())
        .await
        .unwrap_err();
    assert_eq!(err.code(), "PERSIST");
    assert_eq!(recorded(&pool).await.unwrap().len(), 2);
    assert_eq!(
        counter_value(
            &metrics,
            "fw_usage_recorded_total",
            &[dispatched_meter().code()]
        ),
        1.0
    );

    // 3. Optimistic-lock retry commits one USAGE row and increments the counter once.
    sqlx::query(
        "INSERT INTO shipments (id, client_id, note, version) VALUES ('shp_9', 'acme', 'v1', 1)",
    )
    .execute(&pool)
    .await
    .unwrap();

    struct RetryUc {
        meters: Meters,
        repo: ShipmentRepo,
        clock: Arc<ManualClock>,
        attempts: AtomicI32,
    }

    impl UseCase for RetryUc {
        const NAME: UseCaseName = UseCaseName::of("retry-shipment");
        type Command = String;
        type Event = ShipmentDispatched;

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
            db: &'a Reader<'_>,
        ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
            let loaded = self
                .repo
                .find(db, ctx.client(), &cmd)
                .await
                .map_err(|_| UseCaseError::internal(ErrorCode::of("LOAD")))?
                .unwrap();

            if self.attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                // Concurrent writer bumps version between load and update -> triggers retry.
                sqlx::query("UPDATE shipments SET version = version + 1 WHERE id = $1")
                    .bind(cmd.as_str())
                    .execute(&mut *db.conn().await.unwrap())
                    .await
                    .unwrap();
            }

            let updated = loaded.map(|mut s| {
                s.note.push('+');
                s
            });
            let rec = self
                .meters
                .record(
                    ctx,
                    &dispatched_meter(),
                    1,
                    RecordOptions::with_reference("retry-ref"),
                )
                .map_err(|_| UseCaseError::internal(ErrorCode::of("EXECUTE")))?;
            let ev = ShipmentDispatched {
                meta: EventMetadata::new(
                    "ev_retry",
                    ShipmentDispatched::TYPE,
                    cmd.as_str(),
                    self.clock.now(),
                    ctx,
                ),
                shipment_id: (*cmd).clone(),
            };
            Ok(Plan::save(updated, &self.repo, ev).and_step(rec))
        }
    }

    let retry_uc = RetryUc {
        meters: meters.clone(),
        repo: ShipmentRepo { fail_insert: false },
        clock: Arc::clone(&clock),
        attempts: AtomicI32::new(0),
    };
    runner
        .run_with(
            &retry_uc,
            &cx,
            "shp_9".to_owned(),
            ConflictPolicy::retry(3, Duration::from_millis(1)),
        )
        .await
        .unwrap();
    assert_eq!(retry_uc.attempts.load(Ordering::SeqCst), 2);
    let rows = recorded(&pool).await.unwrap();
    assert_eq!(rows.len(), 3);
    assert_eq!(rows[2].reference.as_deref(), Some("retry-ref"));
    assert_eq!(
        counter_value(
            &metrics,
            "fw_usage_recorded_total",
            &[dispatched_meter().code()]
        ),
        2.0
    );
}

#[tokio::test]
async fn log_driver_logs_after_commit_only_and_allows_checks_without_platform() {
    let pool = fresh_outbox_pool().await;
    create_shipments_table(&pool).await;
    let db = Db::from_pool("main", pool.clone(), false);

    let clock = Arc::new(ManualClock::starting_at(now()));
    let cfg_dir = tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("orders"))
        .config_dir(cfg_dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs([
            ("APP_ENV", "local"),
            ("METERING_DRIVER", "log"),
        ]));
    let declared = app.module(MeteringModule::new([dispatched_meter()]));
    let configured = app.configure().await.unwrap();

    let meters_slot = Arc::new(Mutex::new(None));
    let metrics_slot = Arc::new(Mutex::new(None));
    let runner_slot = Arc::new(Mutex::new(None));

    let m_slot = Arc::clone(&meters_slot);
    let met_slot = Arc::clone(&metrics_slot);
    let r_slot = Arc::clone(&runner_slot);
    let db_for_build = db.clone();

    let _built = configured
        .build(async move |boot: &mut Boot| {
            // Log driver requires neither platform nor db.
            let meters = Meters::builder(boot, &declared).build()?;
            let runner = UseCases::new(
                db_for_build,
                boot.clock(),
                boot.ids().clone(),
                boot.metrics(),
            )
            .unwrap();
            *m_slot.lock().unwrap() = Some(meters);
            *met_slot.lock().unwrap() = Some(boot.metrics().clone());
            *r_slot.lock().unwrap() = Some(runner);
            Ok(())
        })
        .await
        .unwrap();

    let meters = meters_slot.lock().unwrap().take().unwrap();
    let metrics = metrics_slot.lock().unwrap().take().unwrap();
    let runner = runner_slot.lock().unwrap().take().unwrap();
    assert_eq!(meters.driver(), MeteringDriver::Log);

    let cx = Context::new(ClientId::new("acme").unwrap());
    let answer = meters
        .check(&cx, &dispatched_meter(), 500, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(
        answer,
        CheckAnswer::Allowed {
            limit: None,
            not_asked: false,
            cached: false,
        }
    );
    assert!(answer.refusal().is_none());

    struct LogUc {
        meters: Meters,
        repo: ShipmentRepo,
        clock: Arc<ManualClock>,
    }

    impl UseCase for LogUc {
        const NAME: UseCaseName = UseCaseName::of("log-shipment");
        type Command = String;
        type Event = ShipmentDispatched;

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
            let step = self
                .meters
                .record(ctx, &dispatched_meter(), 7, RecordOptions::default())
                .map_err(|_| UseCaseError::internal(ErrorCode::of("EXECUTE")))?;
            let ev = ShipmentDispatched {
                meta: EventMetadata::new(
                    "ev_log",
                    ShipmentDispatched::TYPE,
                    cmd.as_str(),
                    self.clock.now(),
                    ctx,
                ),
                shipment_id: (*cmd).clone(),
            };
            let fresh = Fresh::new(
                ctx,
                Shipment {
                    id: (*cmd).clone(),
                    note: "logged".to_owned(),
                },
            );
            Ok(Plan::save(fresh, &self.repo, ev).and_step(step))
        }
    }

    // Rollback does NOT run after_commit -> counter remains 0.
    let fail_uc = LogUc {
        meters: meters.clone(),
        repo: ShipmentRepo { fail_insert: true },
        clock: Arc::clone(&clock),
    };
    let _ = runner
        .run(&fail_uc, &cx, "shp_rollback".to_owned())
        .await
        .unwrap_err();
    assert_eq!(
        counter_value(
            &metrics,
            "fw_usage_recorded_total",
            &[dispatched_meter().code()]
        ),
        0.0
    );

    // Commit runs after_commit -> counter increments to 1, and no USAGE row is left in outbox.
    let ok_uc = LogUc {
        meters: meters.clone(),
        repo: ShipmentRepo { fail_insert: false },
        clock: Arc::clone(&clock),
    };
    runner
        .run(&ok_uc, &cx, "shp_commit".to_owned())
        .await
        .unwrap();
    assert_eq!(
        counter_value(
            &metrics,
            "fw_usage_recorded_total",
            &[dispatched_meter().code()]
        ),
        1.0
    );
    assert!(recorded(&pool).await.unwrap().is_empty());
}

#[tokio::test]
async fn record_and_check_reject_programming_errors() {
    let clock = Arc::new(ManualClock::starting_at(now()));
    let cfg_dir = tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("orders"))
        .config_dir(cfg_dir.path())
        .clock(clock.clone())
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            ("METERING_REFUSALS_INTERVAL", "0s"),
        ]));
    let declared = app.module(MeteringModule::new([dispatched_meter()]));
    let configured = app.configure().await.unwrap();
    let platform = Arc::new(TestMeteringPlatform::new("orders"));
    let meters_slot = Arc::new(Mutex::new(None));
    let m_slot = Arc::clone(&meters_slot);
    let plat = Arc::clone(&platform);

    let _built = configured
        .build(async move |boot: &mut Boot| {
            let m = Meters::builder(boot, &declared).platform(plat).build()?;
            *m_slot.lock().unwrap() = Some(m);
            Ok(())
        })
        .await
        .unwrap();
    let meters = meters_slot.lock().unwrap().take().unwrap();
    let cx = Context::new(ClientId::new("acme").unwrap());
    let platform_cx = Context::new(ClientId::platform());

    // Platform client refused.
    assert!(matches!(
        meters.record(
            &platform_cx,
            &dispatched_meter(),
            1,
            RecordOptions::default()
        ),
        Err(MeteringError::PlatformClient)
    ));
    assert!(matches!(
        meters
            .check(&platform_cx, &dispatched_meter(), 1, WhenUnavailable::Allow)
            .await,
        Err(MeteringError::PlatformClient)
    ));

    // Undeclared meter (and meter with same code but different unit) refused.
    let wrong_unit = Meter::new(
        dispatched_meter().code(),
        "bytes",
        "Shipments dispatched",
        "One per shipment handed to a carrier.",
    );
    assert!(matches!(
        meters.record(&cx, &wrong_unit, 1, RecordOptions::default()),
        Err(MeteringError::UndeclaredMeter { .. })
    ));
    assert!(matches!(
        meters
            .check(&cx, &rendered_meter(), 1, WhenUnavailable::Allow)
            .await,
        Err(MeteringError::UndeclaredMeter { .. })
    ));

    // Non-positive and over-bound quantities refused.
    for bad_qty in [0, -1, -50, MAX_QUANTITY + 1] {
        assert!(matches!(
            meters.record(&cx, &dispatched_meter(), bad_qty, RecordOptions::default()),
            Err(MeteringError::InvalidQuantity { .. })
        ));
        assert!(matches!(
            meters
                .check(&cx, &dispatched_meter(), bad_qty, WhenUnavailable::Allow)
                .await,
            Err(MeteringError::InvalidQuantity { .. })
        ));
    }

    // Blank and >200-char references refused; 200 Unicode chars accepted.
    assert!(matches!(
        meters.record(
            &cx,
            &dispatched_meter(),
            1,
            RecordOptions::with_reference("")
        ),
        Err(MeteringError::InvalidReference { .. })
    ));
    assert!(matches!(
        meters.record(
            &cx,
            &dispatched_meter(),
            1,
            RecordOptions::with_reference("   ")
        ),
        Err(MeteringError::InvalidReference { .. })
    ));
    assert!(matches!(
        meters.record(
            &cx,
            &dispatched_meter(),
            1,
            RecordOptions::with_reference("r".repeat(201))
        ),
        Err(MeteringError::InvalidReference { .. })
    ));
    assert!(
        meters
            .record(
                &cx,
                &dispatched_meter(),
                MAX_QUANTITY,
                RecordOptions::with_reference("é".repeat(200))
            )
            .is_ok()
    );

    // Correlation id > 100 chars refused.
    let long_corr_cx = cx
        .clone()
        .with_correlation(CorrelationId::new("c".repeat(101)).unwrap());
    assert!(matches!(
        meters.record(
            &long_corr_cx,
            &dispatched_meter(),
            1,
            RecordOptions::default()
        ),
        Err(MeteringError::InvalidCorrelationId { .. })
    ));

    // Platform was never asked during rejected checks.
    assert!(platform.questions().is_empty());

    // Sanity check cache with headroom calculation.
    let end = now().checked_add(SignedDuration::from_hours(1)).unwrap();
    platform.answer(
        "acme",
        dispatched_meter().code(),
        CheckReply::allowed(10, QuotaWindow::Hour, end),
    );
    let a1 = meters
        .check(&cx, &dispatched_meter(), 2, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(
        a1,
        CheckAnswer::Allowed {
            limit: Some(RemainingLimit {
                remaining: 10,
                window: QuotaWindow::Hour,
                window_ends_at: end,
            }),
            not_asked: false,
            cached: false,
        }
    );
    let a2 = meters
        .check(&cx, &dispatched_meter(), 5, WhenUnavailable::Refuse)
        .await
        .unwrap();
    assert_eq!(
        a2,
        CheckAnswer::Allowed {
            limit: Some(RemainingLimit {
                remaining: 7, // headroom 12 - 5
                window: QuotaWindow::Hour,
                window_ends_at: end,
            }),
            not_asked: false,
            cached: true,
        }
    );
    assert_eq!(platform.questions().len(), 1);
}
