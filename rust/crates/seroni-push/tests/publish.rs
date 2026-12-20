//! Publishing a push: the `PUSH` row is written in the caller's transaction, rolled back with it,
//! wakes the outbox processor on commit, and carries the four options (push contract section 18).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{TICKET_KEY, at, build};
use serde::Serialize;
use serde_json::json;
use seroni_core::metrics::Metrics;
use seroni_core::{ClientId, Context, FixedClock, Ids, PrincipalId};
use seroni_db::{Db, Reader, migrations};
use seroni_push::{PublishError, PushModule, Pushes};
use seroni_test::{OutboxPush, outbox_pushes};
use seroni_usecase::{
    Authorized, DomainEvent, ErrorCode, ErrorKind, EventMetadata, EventType, Events, Grant, Plan,
    Push, UseCase, UseCaseError, UseCaseName, UseCases, Valid, migration_set,
};
use sqlx::PgPool;
use sqlx::postgres::{PgListener, PgPoolOptions};
use tokio::time::timeout;

struct Rig {
    pool: PgPool,
    db: Db,
    url: String,
    pushes: Pushes,
}

async fn rig(env: &[(&str, &str)]) -> Rig {
    let database = seroni_test::postgres()
        .await
        .unwrap()
        .fresh_database()
        .await
        .unwrap();
    let pool = PgPoolOptions::new()
        .max_connections(4)
        .connect(&database.url)
        .await
        .unwrap();
    migrations::apply("main", &pool, &[migration_set()])
        .await
        .unwrap();
    let db = Db::from_pool("main", pool.clone(), true);
    let mut full = vec![("PUSH_TICKET_KEY", TICKET_KEY)];
    full.extend_from_slice(env);
    let pushes = build(
        PushModule::new("fulfil").topic("fulfil:order:{id}", &["fulfil:order:view"]),
        &full,
        db.clone(),
    )
    .await
    .unwrap();
    Rig {
        pool,
        db,
        url: database.url.clone(),
        pushes,
    }
}

fn acme() -> Context {
    Context::new(ClientId::new("acme").unwrap()).with_principal(PrincipalId::new("usr_1").unwrap())
}

fn platform() -> Context {
    Context::new(ClientId::platform())
}

fn changed(topic: &str) -> Push {
    Push::new(topic, "order.changed", &json!({"id": 7}))
}

async fn rows(rig: &Rig) -> Vec<OutboxPush> {
    outbox_pushes(&rig.pool).await.unwrap()
}

#[tokio::test]
async fn a_push_is_a_row_written_in_the_callers_transaction() {
    let rig = rig(&[]).await;
    let mut tx = rig.db.begin_read_committed().await.unwrap();
    rig.pushes
        .publish(&mut tx, &acme(), changed("fulfil:order:ord_1"))
        .await
        .unwrap();
    assert!(
        rows(&rig).await.is_empty(),
        "uncommitted rows are invisible"
    );
    tx.commit().await.unwrap();

    let got = rows(&rig).await;
    assert_eq!(got.len(), 1);
    let row = &got[0];
    assert_eq!(row.message_group.as_deref(), Some("fulfil:order:ord_1"));
    assert_eq!(row.client_id, "acme");
    assert_eq!(row.topic(), "fulfil:order:ord_1");
    assert_eq!(row.event_type(), "order.changed");
    assert_eq!(row.data(), &json!({"id": 7}));
    assert_eq!(row.client_code(), Some("acme"));
    assert_eq!(row.push_id(), row.id);
    let text: String =
        sqlx::query_scalar("SELECT payload FROM outbox_messages WHERE type = 'PUSH'")
            .fetch_one(&rig.pool)
            .await
            .unwrap();
    assert_eq!(
        text,
        format!(
            "{{\"topic\":\"fulfil:order:ord_1\",\"type\":\"order.changed\",\"data\":{{\"id\":7}},\"clientCode\":\"acme\",\"pushId\":\"{}\"}}",
            row.id
        )
    );
}

#[tokio::test]
async fn a_rolled_back_transaction_publishes_nothing() {
    let rig = rig(&[]).await;
    let mut tx = rig.db.begin_read_committed().await.unwrap();
    rig.pushes
        .publish(&mut tx, &acme(), changed("fulfil:order:ord_1"))
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert!(rows(&rig).await.is_empty());
}

#[tokio::test]
async fn the_row_wakes_the_outbox_processor_when_the_transaction_commits_and_not_before() {
    let rig = rig(&[]).await;
    let mut listener = PgListener::connect(&rig.url).await.unwrap();
    listener.listen("fc_outbox_push").await.unwrap();

    let mut tx = rig.db.begin_read_committed().await.unwrap();
    rig.pushes
        .publish(&mut tx, &acme(), changed("fulfil:order:ord_1"))
        .await
        .unwrap();
    let before = timeout(Duration::from_millis(300), listener.recv()).await;
    assert!(before.is_err(), "no wake-up before the commit");
    tx.commit().await.unwrap();
    let after = timeout(Duration::from_secs(5), listener.recv())
        .await
        .expect("a wake-up after the commit")
        .unwrap();
    assert_eq!(after.channel(), "fc_outbox_push");

    let mut tx = rig.db.begin_read_committed().await.unwrap();
    rig.pushes
        .publish(&mut tx, &acme(), changed("fulfil:order:ord_2"))
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    let rolled = timeout(Duration::from_millis(300), listener.recv()).await;
    assert!(rolled.is_err(), "a rolled-back push wakes nobody");
}

#[tokio::test]
async fn the_four_options_reach_the_row() {
    let rig = rig(&[]).await;
    let mut tx = rig.db.begin_read_committed().await.unwrap();
    let cx = acme();
    rig.pushes
        .publish_batch(
            &mut tx,
            &cx,
            &[
                changed("fulfil:order:a").ungrouped(),
                changed("fulfil:order:b").with_message_group("fulfil:board"),
                changed("fulfil:order:c").with_id("push_0123456789"),
                changed("fulfil:order:d").with_client_code("globex"),
            ],
        )
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let got = rows(&rig).await;
    assert_eq!(got.len(), 4);
    assert_eq!(got[0].message_group, None, "no message group");
    assert_eq!(got[1].message_group.as_deref(), Some("fulfil:board"));
    assert_eq!(got[2].id, "push_0123456789");
    assert_eq!(got[2].push_id(), "push_0123456789");
    assert_eq!(got[3].client_code(), Some("globex"));
    assert_eq!(
        got[3].client_id, "acme",
        "the row's client stays the Context's"
    );
    let order: Vec<&str> = got.iter().map(OutboxPush::topic).collect();
    assert_eq!(
        order,
        [
            "fulfil:order:a",
            "fulfil:order:b",
            "fulfil:order:c",
            "fulfil:order:d"
        ]
    );
}

#[tokio::test]
async fn a_platform_scoped_push_names_no_client() {
    let rig = rig(&[]).await;
    rig.pushes
        .publish_alone(&platform(), changed("fulfil:announcements"))
        .await
        .unwrap();
    let got = rows(&rig).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].client_code(), None);
    assert!(!got[0].payload.to_string().contains("clientCode"));
}

#[tokio::test]
async fn publishing_alone_commits_at_once() {
    let rig = rig(&[]).await;
    rig.pushes
        .publish_alone(&acme(), changed("fulfil:order:ord_1"))
        .await
        .unwrap();
    rig.pushes
        .publish_batch_alone(
            &acme(),
            &[changed("fulfil:order:ord_2"), changed("fulfil:order:ord_3")],
        )
        .await
        .unwrap();
    assert_eq!(rows(&rig).await.len(), 3);
}

#[tokio::test]
async fn one_invalid_push_writes_none_of_the_batch() {
    let rig = rig(&[]).await;
    let bad = Push::new("fulfil", "order.changed", &json!({}));
    let err = rig
        .pushes
        .publish_batch_alone(&acme(), &[changed("fulfil:order:ok"), bad])
        .await
        .unwrap_err();
    assert!(
        matches!(&err, PublishError::Invalid(e) if e.reason == "TOPIC_INVALID"),
        "{err:?}"
    );
    assert!(rows(&rig).await.is_empty());

    let reserved = Push::new("fulfil:order:x", "reset", &json!({}));
    let err = rig
        .pushes
        .publish_alone(&acme(), reserved)
        .await
        .unwrap_err();
    assert!(matches!(&err, PublishError::Invalid(e) if e.reason == "TYPE_RESERVED"));
    let bad_id = changed("fulfil:order:x").with_id("not valid!");
    let err = rig.pushes.publish_alone(&acme(), bad_id).await.unwrap_err();
    assert!(matches!(&err, PublishError::Invalid(e) if e.reason == "PUSH_ID_INVALID"));
    let bad_client = changed("fulfil:order:x").with_client_code("  ");
    let err = rig
        .pushes
        .publish_alone(&acme(), bad_client)
        .await
        .unwrap_err();
    assert!(matches!(&err, PublishError::Invalid(e) if e.reason == "CLIENT_INVALID"));
    assert!(rows(&rig).await.is_empty());
}

#[tokio::test]
async fn an_invalid_push_in_the_callers_transaction_writes_none_of_the_batch() {
    let rig = rig(&[("PUSH_MAX_DATA_BYTES", "16")]).await;
    let mut tx = rig.db.begin_read_committed().await.unwrap();
    let big = Push::new(
        "fulfil:order:x",
        "order.changed",
        &json!({"note": "0123456789"}),
    );
    let err = rig
        .pushes
        .publish_batch(&mut tx, &acme(), &[changed("fulfil:order:ok"), big])
        .await
        .unwrap_err();
    assert!(
        matches!(&err, PublishError::Invalid(e) if e.reason == "DATA_TOO_LARGE"),
        "{err:?}"
    );
    tx.commit().await.unwrap();
    assert!(
        rows(&rig).await.is_empty(),
        "the valid push before it was not written either"
    );
}

#[tokio::test]
async fn push_max_data_bytes_is_the_limit() {
    let rig = rig(&[("PUSH_MAX_DATA_BYTES", "16")]).await;
    assert_eq!(rig.pushes.max_data_bytes(), 16);
    let big = Push::new(
        "fulfil:order:x",
        "order.changed",
        &json!({"note": "0123456789"}),
    );
    let err = rig.pushes.publish_alone(&acme(), big).await.unwrap_err();
    assert!(
        matches!(&err, PublishError::Invalid(e) if e.reason == "DATA_TOO_LARGE"),
        "{err:?}"
    );
    rig.pushes
        .publish_alone(
            &acme(),
            Push::new("fulfil:order:x", "order.changed", &json!({"a": 1})),
        )
        .await
        .unwrap();
    assert_eq!(rows(&rig).await.len(), 1);
}

// ---- the plan step -------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
struct OrderChanged {
    #[serde(skip)]
    meta: EventMetadata,
}

impl DomainEvent for OrderChanged {
    const TYPE: EventType = EventType::of("fulfil:orders:order:changed");
    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct ChangeOrder {
    events: Events,
    push: Push,
}

impl UseCase for ChangeOrder {
    const NAME: UseCaseName = UseCaseName::of("change-order");
    type Command = ();
    type Event = OrderChanged;

    async fn authorize(&self, _ctx: &Context, _cmd: Valid<'_, ()>) -> Result<Grant, UseCaseError> {
        Ok(Grant::public())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        _cmd: Authorized<'a, ()>,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, OrderChanged>, UseCaseError> {
        let event = OrderChanged {
            meta: self.events.metadata::<OrderChanged>(ctx, "ord_1"),
        };
        Ok(Plan::emit(event).and_push(self.push.clone()))
    }
}

fn runner(rig: &Rig) -> (UseCases, Events) {
    let clock = Arc::new(FixedClock::at(at()));
    let ids = Ids::seeded(clock.clone(), 1);
    let metrics = Metrics::memory(100).unwrap();
    let base = UseCases::new(rig.db.clone(), clock.clone(), ids.clone(), &metrics).unwrap();
    (rig.pushes.configure_runner(&base), Events::new(clock, ids))
}

#[tokio::test]
async fn a_plan_step_writes_the_row_with_the_event_in_one_transaction() {
    let rig = rig(&[]).await;
    let (runner, events) = runner(&rig);
    let uc = ChangeOrder {
        events,
        push: changed("fulfil:order:ord_1").with_message_group("fulfil:board"),
    };
    runner.run(&uc, &acme(), ()).await.unwrap();
    let got = rows(&rig).await;
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].message_group.as_deref(), Some("fulfil:board"));
    assert_eq!(got[0].client_code(), Some("acme"));
    let events: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox_messages WHERE type = 'EVENT'")
            .fetch_one(&rig.pool)
            .await
            .unwrap();
    assert_eq!(events, 1, "the event and the push committed together");
}

#[tokio::test]
async fn the_runner_enforces_push_max_data_bytes_and_a_refused_run_writes_nothing() {
    let rig = rig(&[("PUSH_MAX_DATA_BYTES", "16")]).await;
    let (runner, events) = runner(&rig);
    let uc = ChangeOrder {
        events,
        push: Push::new(
            "fulfil:order:x",
            "order.changed",
            &json!({"note": "0123456789"}),
        ),
    };
    let err = runner.run(&uc, &acme(), ()).await.unwrap_err();
    assert_eq!(err.kind(), ErrorKind::Internal);
    assert_eq!(err.error_code(), &ErrorCode::of("INVALID_PUSH"));
    let all: i64 = sqlx::query_scalar("SELECT count(*) FROM outbox_messages")
        .fetch_one(&rig.pool)
        .await
        .unwrap();
    assert_eq!(all, 0);
}
