//! The dispatch "once" owner (`claim_once` in a transaction of its own, a use case joined to it,
//! then the owner's commit or rollback) and what a joined run's after-commit function does
//! (write-path contract section 4a, item 7): it runs after the owner commits, and not when the
//! owner's work fails.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use serde::Serialize;
use seroni_core::metrics::Metrics;
use seroni_core::{ClientId, Clock, Context, FixedClock, Ids, PrincipalId};
use seroni_db::{Db, Reader, migrations};
use seroni_logres::{claim_once, migration_set as once_migrations};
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
