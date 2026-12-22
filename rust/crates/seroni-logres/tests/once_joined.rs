//! The dispatch "once" owner (`claim_once` in a transaction of its own, a use case joined to it,
//! then the owner's commit or rollback) and what a joined run's after-commit function does
//! (write-path contract section 4a, item 7): it runs after the owner commits, and not when the
//! owner's work fails.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use serde::Serialize;
use seroni_core::metrics::Metrics;
use seroni_core::{ClientId, Clock, Context, CorrelationId, FixedClock, Ids, PrincipalId};
use seroni_db::{Db, Reader, Tx, migrations};
use seroni_logres::{
    Delivery, DeliveryMeta, Once, OnceError, claim_once, migration_set as once_migrations,
    purge_once_before,
};
use seroni_usecase::{
    Authorized, DomainEvent, EventMetadata, EventType, Events, Grant, ModuleStep, Plan, UseCase,
    UseCaseError, UseCaseName, UseCases, Valid, migration_set,
};
use sqlx::postgres::PgPoolOptions;

#[derive(Debug, Clone, Serialize)]
struct Flagged {
    #[serde(skip)]
    meta: EventMetadata,
}

impl DomainEvent for Flagged {
    const TYPE: EventType = EventType::of("shop:stock:thing:flagged");
    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

/// A use case whose only effect outside the database is an after-commit function.
struct Flag {
    events: Events,
    ran: Arc<AtomicU32>,
}

impl UseCase for Flag {
    const NAME: UseCaseName = UseCaseName::of("flag-thing");
    type Command = String;
    type Event = Flagged;

    async fn authorize(
        &self,
        _ctx: &Context,
        _cmd: Valid<'_, String>,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::public())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, String>,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Flagged>, UseCaseError> {
        let ran = Arc::clone(&self.ran);
        Ok(Plan::emit(Flagged {
            meta: self.events.metadata::<Flagged>(ctx, &cmd),
        })
        .and_step(ModuleStep::after_commit(move || {
            ran.fetch_add(1, Ordering::SeqCst);
        })))
    }
}

struct Rig {
    db: Db,
    runner: UseCases,
    flag: Flag,
    ctx: Context,
    ran: Arc<AtomicU32>,
}

fn clock() -> Arc<dyn Clock> {
    Arc::new(FixedClock::at("2026-12-20T10:00:00Z".parse().unwrap()))
}

async fn rig() -> Rig {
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
    migrations::apply("main", &pool, &[migration_set(), once_migrations()])
        .await
        .unwrap();
    let db = Db::from_pool("main", pool, true);
    let ids = Ids::seeded(clock(), 1);
    let runner = UseCases::new(db.clone(), clock(), ids.clone(), &Metrics::noop()).unwrap();
    let ran = Arc::new(AtomicU32::new(0));
    Rig {
        flag: Flag {
            events: Events::new(clock(), ids),
            ran: Arc::clone(&ran),
        },
        ctx: Context::new(ClientId::new("acme").unwrap())
            .with_principal(PrincipalId::new("svc-1").unwrap()),
        db,
        runner,
        ran,
    }
}

impl Rig {
    /// A delivery handled as the template's review handler does: claim, run the use case joined,
    /// then commit, unless `owner_fails`: the owner's own work fails after the use case succeeded
    /// and its transaction is rolled back.
    async fn deliver(&self, job_id: &str, owner_fails: bool) -> &'static str {
        let mut tx = self.db.begin_read_committed().await.unwrap();
        if !claim_once(&mut tx, "review", job_id).await.unwrap() {
            tx.rollback().await.unwrap();
            return "duplicate";
        }
        let before = self.ran.load(Ordering::SeqCst);
        self.runner
            .run_joined(&self.flag, &self.ctx, "thing-1".to_owned(), &mut tx)
            .await
            .unwrap();
        assert_eq!(
            self.ran.load(Ordering::SeqCst),
            before,
            "the function waits for the owner's commit"
        );
        if owner_fails {
            tx.rollback().await.unwrap();
            "rolled back"
        } else {
            tx.commit().await.unwrap();
            "committed"
        }
    }

    async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql)
            .fetch_one(self.db.pool())
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn the_after_commit_function_runs_after_the_owner_commits_and_not_when_its_work_fails() {
    let rig = rig().await;

    // The owner's work fails after the use case succeeded: nothing is kept, nothing ran.
    assert_eq!(rig.deliver("job-1", true).await, "rolled back");
    assert_eq!(rig.ran.load(Ordering::SeqCst), 0);
    assert_eq!(rig.count("SELECT count(*) FROM fw_dispatch_once").await, 0);
    assert_eq!(rig.count("SELECT count(*) FROM outbox_messages").await, 0);

    // The same delivery again (the platform retries it) commits, and the function runs once, in
    // the owner's commit.
    assert_eq!(rig.deliver("job-1", false).await, "committed");
    assert_eq!(rig.ran.load(Ordering::SeqCst), 1);
    assert_eq!(rig.count("SELECT count(*) FROM fw_dispatch_once").await, 1);
    assert_eq!(
        rig.count("SELECT count(*) FROM outbox_messages WHERE type = 'EVENT'")
            .await,
        1
    );

    // A duplicate is claimed already: the use case does not run, so the function does not.
    assert_eq!(rig.deliver("job-1", false).await, "duplicate");
    assert_eq!(rig.ran.load(Ordering::SeqCst), 1);
}

fn delivery(job_id: &str) -> Delivery {
    Delivery {
        meta: DeliveryMeta {
            job_id: job_id.to_owned(),
            event_type: "shop:stock:thing:review".to_owned(),
            client: None,
            attempt: 1,
            source: String::new(),
            subject: String::new(),
            message_group: String::new(),
            correlation_id: CorrelationId::generate(),
            data_only: false,
            raw: Vec::new(),
            context_data: Vec::new(),
        },
        data: None,
    }
}

#[tokio::test]
async fn once_commits_the_work_with_its_record_and_only_when_it_succeeded() {
    let rig = rig().await;
    let delivery = delivery("job-1");
    let flag = async |tx: &mut Tx| {
        rig.runner
            .run_joined(&rig.flag, &rig.ctx, "thing-1".to_owned(), tx)
            .await
            .unwrap();
    };

    let failed = delivery
        .once(&rig.db, "review", async |tx| {
            flag(tx).await;
            Err::<(), _>("the owner's own work failed")
        })
        .await;
    assert!(
        matches!(failed, Err(OnceError::Work("the owner's own work failed"))),
        "{failed:?}"
    );
    assert_eq!(rig.ran.load(Ordering::SeqCst), 0);
    assert_eq!(rig.count("SELECT count(*) FROM fw_dispatch_once").await, 0);
    assert_eq!(rig.count("SELECT count(*) FROM outbox_messages").await, 0);

    // redelivered: it runs, and is kept
    let ran = delivery
        .once(&rig.db, "review", async |tx| {
            flag(tx).await;
            Ok::<_, &str>(7)
        })
        .await;
    assert_eq!(ran.unwrap(), Once::Ran(7));
    assert_eq!(rig.ran.load(Ordering::SeqCst), 1);
    assert_eq!(rig.count("SELECT count(*) FROM fw_dispatch_once").await, 1);

    let again = delivery
        .once(&rig.db, "review", async |tx| {
            flag(tx).await;
            Ok::<_, &str>(8)
        })
        .await;
    assert_eq!(again.unwrap(), Once::AlreadyDone);
    assert_eq!(rig.ran.load(Ordering::SeqCst), 1);

    // another handler does its own work for the same job
    let other = delivery
        .once(&rig.db, "notify", async |_tx| Ok::<_, &str>(9))
        .await;
    assert_eq!(other.unwrap(), Once::Ran(9));

    let misnamed = delivery
        .once(&rig.db, "no spaces", async |_tx| Ok::<_, &str>(9))
        .await;
    assert!(matches!(misnamed, Err(OnceError::HandlerName(_))));
}

#[tokio::test]
async fn a_purge_deletes_the_old_records_in_batches_and_no_others() {
    let rig = rig().await;
    sqlx::query(
        "INSERT INTO fw_dispatch_once (handler, job_id, processed_at) \
         SELECT 'h', 'old-' || g, timestamptz '2026-11-01T00:00:00Z' FROM generate_series(1, 12000) g \
         UNION ALL SELECT 'h', 'new', timestamptz '2026-12-01T00:00:00Z'",
    )
    .execute(rig.db.pool())
    .await
    .unwrap();
    // records what each statement deletes
    sqlx::raw_sql(
        "CREATE TABLE batches (n bigint);
         CREATE FUNCTION note_batch() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN INSERT INTO batches SELECT count(*) FROM gone; RETURN NULL; END $$;
         CREATE TRIGGER note AFTER DELETE ON fw_dispatch_once REFERENCING OLD TABLE AS gone
         FOR EACH STATEMENT EXECUTE FUNCTION note_batch();",
    )
    .execute(rig.db.pool())
    .await
    .unwrap();

    let before = "2026-11-22T00:00:00Z".parse().unwrap();
    assert_eq!(purge_once_before(&rig.db, before).await.unwrap(), 12_000);
    assert_eq!(rig.count("SELECT max(n) FROM batches").await, 5_000);
    assert_eq!(
        rig.count("SELECT count(*) FROM fw_dispatch_once WHERE job_id = 'new'")
            .await,
        1
    );
    assert_eq!(rig.count("SELECT count(*) FROM fw_dispatch_once").await, 1);
}
