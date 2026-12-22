//! Helpers shared by the tests of `seroni-workflow`.
#![allow(
    dead_code,
    unreachable_pub,
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic
)]

use std::sync::{Arc, Mutex};

use jiff::SignedDuration;
use serde::Serialize;
use seroni_core::config::Environment;
use seroni_core::metrics::Metrics;
use seroni_core::{
    AppBuilder, AppName, Boot, ClientId, Clock, Context, FixedClock, Ids, ManualClock, PrincipalId,
    parse_instant,
};
use seroni_db::{Databases, Db, Reader, migrations};
use seroni_partitions::{PartitionManager, PassTrigger};
use seroni_push::{PushModule, Pushes};
use seroni_test::OutboxPush;
use seroni_usecase::{
    Authorized, DomainEvent, ErrorCode, EventMetadata, EventType, Grant, Plan, UseCase,
    UseCaseError, UseCaseName, UseCases, Valid,
};
use seroni_workflow::testing::WorkflowTestPlatform;
use seroni_workflow::{
    StartOptions, WorkflowConfig, WorkflowKind, WorkflowPushes, Workflows, migration_set, tables,
    topic_pattern,
};

/// The `test-2026-a` key of `conformance/push/tickets.json`: a published test key, never a real one.
pub const TICKET_KEY: &str = "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc";
pub const SECRET_INPUT: &str = "s3cret-input-7f3a";
pub const SECRET_DATA: &str = "s3cret-data-91bc";
pub const SECRET_OUTPUT: &str = "s3cret-output-42de";

#[derive(Serialize)]
struct Started {
    #[serde(skip)]
    meta: EventMetadata,
}

impl DomainEvent for Started {
    const TYPE: EventType = EventType::of("orders:pushes:flow:started");

    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct Start {
    pub wf: Workflows,
    kind: WorkflowKind<String, String, String>,
    options: StartOptions,
    ids: Ids,
    pub clock: Arc<dyn Clock>,
    run_id: Arc<Mutex<String>>,
}

impl UseCase for Start {
    const NAME: UseCaseName = UseCaseName::of("start-push-flow");
    type Command = String;
    type Event = Started;

    async fn authorize(
        &self,
        _ctx: &Context,
        _cmd: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::allowed())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let input: &String = &cmd;
        let started = self
            .wf
            .start(ctx, &self.kind, input, self.options.clone())
            .map_err(|e| UseCaseError::conflict(ErrorCode::of("WORKFLOW_START"), e.to_string()))?;
        *self.run_id.lock().unwrap() = started.id().to_owned();
        let meta = EventMetadata::new(
            self.ids.generate(),
            Started::TYPE,
            started.id(),
            self.clock.now(),
            ctx,
        );
        Ok(Plan::emit(Started { meta }).and_step(started.into_step()))
    }
}

/// A migrated database, a clock and the engine, with or without the push handle.
pub struct Rig {
    pub db: Db,
    pub clock: Arc<ManualClock>,
    pub clock_dyn: Arc<dyn Clock>,
    pub wf: Workflows,
}

pub async fn rig(with_pushes: bool) -> Rig {
    let pg = seroni_test::postgres().await.expect("postgres");
    let test_db = pg.fresh_database().await.expect("fresh_database");
    let pool = sqlx::PgPool::connect(&test_db.url)
        .await
        .expect("connect db");
    let db = Db::from_pool("main", pool, true);
    let clock = Arc::new(ManualClock::starting_at(
        parse_instant("2026-12-18T09:00:00Z").expect("instant"),
    ));
    let clock_dyn: Arc<dyn Clock> = clock.clone();
    migrations::apply(
        "main",
        db.pool(),
        &[
            seroni_usecase::migration_set(),
            seroni_partitions::migration_set(),
            migration_set(),
        ],
    )
    .await
    .expect("apply migrations");
    PartitionManager::new(
        db.clone(),
        tables(SignedDuration::from_hours(90 * 24)),
        clock_dyn.clone(),
    )
    .expect("partition manager")
    .run_pass(PassTrigger::Loop, None)
    .await
    .expect("initial partitions");

    let mut wf = Workflows::new(db.clone(), clock_dyn.clone(), WorkflowConfig::default());
    if with_pushes {
        wf = wf.with_pushes(WorkflowPushes::new(&build_pushes(db.clone()).await));
    }
    wf.deliver_to("orders", "https://orders.example.com/fc/dispatch/workflows")
        .expect("deliver_to");
    Rig {
        db,
        clock,
        clock_dyn,
        wf,
    }
}

impl Rig {
    /// Starts one run of `kind` in a use case and returns its id.
    pub async fn start(&self, kind: WorkflowKind<String, String, String>) -> String {
        self.start_with(kind, StartOptions::new()).await
    }

    /// [`Rig::start`] with options.
    pub async fn start_with(
        &self,
        kind: WorkflowKind<String, String, String>,
        options: StartOptions,
    ) -> String {
        let ids = Ids::new(self.clock_dyn.clone());
        let runner = UseCases::new(
            self.db.clone(),
            self.clock_dyn.clone(),
            ids.clone(),
            &Metrics::noop(),
        )
        .expect("use case runner");
        let run_id = Arc::new(Mutex::new(String::new()));
        let start = Start {
            wf: self.wf.clone(),
            kind,
            options,
            ids,
            clock: self.clock_dyn.clone(),
            run_id: Arc::clone(&run_id),
        };
        let cx = Context::new(ClientId::new("acme").expect("client"))
            .with_principal(PrincipalId::new("usr_ann").expect("principal"));
        runner
            .run(&start, &cx, SECRET_INPUT.to_owned())
            .await
            .expect("start");
        run_id.lock().unwrap().clone()
    }

    /// Delivers the platform's jobs until nothing is left to deliver.
    pub async fn run(&self) {
        WorkflowTestPlatform::new(self.wf.clone(), self.clock_dyn.clone())
            .run()
            .await
            .expect("run to the end");
    }

    pub async fn pushes(&self) -> Vec<OutboxPush> {
        seroni_test::outbox_pushes(self.db.pool())
            .await
            .expect("pushes")
    }

    /// `(state, current_state, transitions, started_at is set)` of the run's row.
    pub async fn run_row(&self, run_id: &str) -> (String, String, i32, bool) {
        sqlx::query_as(
            "SELECT state, current_state, transitions, started_at IS NOT NULL \
             FROM fw_workflow_runs WHERE id = $1",
        )
        .bind(run_id)
        .fetch_one(self.db.pool())
        .await
        .expect("run row")
    }

    /// `(seq, state_name, state_kind, outcome, next_state)` of the run's transition rows.
    pub async fn transition_rows(
        &self,
        run_id: &str,
    ) -> Vec<(i32, String, String, String, Option<String>)> {
        sqlx::query_as(
            "SELECT seq, state_name, state_kind, outcome, next_state \
             FROM fw_workflow_transitions WHERE run_id = $1 ORDER BY seq",
        )
        .bind(run_id)
        .fetch_all(self.db.pool())
        .await
        .expect("transition rows")
    }
}

pub async fn build_pushes(db: Db) -> Pushes {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("orders"))
        .config_dir(dir.path().join("none"))
        .clock(Arc::new(FixedClock::at(
            "2026-12-18T09:00:00Z".parse().unwrap(),
        )))
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            ("PUSH_TICKET_KEY", TICKET_KEY),
        ]));
    let declared = app.module(
        PushModule::new("orders").topic(&topic_pattern("orders"), &["orders:workflow:view"]),
    );
    let slot = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let _built = app
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            *out.lock().unwrap() = Some(declared.build(boot, &Databases::of(db))?);
            Ok(())
        })
        .await
        .unwrap();
    slot.lock().unwrap().take().unwrap()
}
