//! `conformance/usecase/scenarios.json` (write-path contract sections 3a, 4, 4a, 5) plus
//! `NoChange`, `Append`, `Grant::require`, and `Grant::require_service`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[allow(dead_code)]
mod common;

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::error::Error as StdError;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use seroni_conformance::json;
use seroni_core::metrics::Metrics;
use seroni_core::{
    BoxFuture, ClientId, Context, FixedClock, Ids, Permission, PrincipalId, PrincipalKind,
    ServiceError,
};
use seroni_db::{Db, DbError, Reader, Tx};
use seroni_usecase::{
    Aggregate, Appender, AuditEntry, Authorized, ConflictPolicy, DomainEvent, ErasedEvent,
    ErrorCode, EventMetadata, EventType, Events, Fresh, Grant, Loaded, LoadedUseCase, Plan,
    Repository, Sink, SinkError, UseCase, UseCaseError, UseCaseName, UseCases, Valid, VersionCheck,
};
use sqlx::error::{DatabaseError, ErrorKind};
use sqlx::{Executor, PgPool};

const SCENARIO_TABLE_SQL: &str = r#"
CREATE TABLE thing (id text PRIMARY KEY, client_id text, version bigint, name text, code text UNIQUE);
CREATE FUNCTION thing_commit_check() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.name = 'commit-fails' THEN RAISE EXCEPTION 'deferred check failed' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER thing_commit_check AFTER INSERT ON thing DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION thing_commit_check();
"#;

#[derive(Debug, Clone)]
struct Thing {
    id: String,
    name: String,
    code: Option<String>,
}

impl Aggregate for Thing {
    type Id = String;
    fn id(&self) -> &Self::Id {
        &self.id
    }
}

#[derive(Debug, Serialize)]
struct ThingEvent {
    #[serde(skip)]
    meta: EventMetadata,
    id: String,
}

impl DomainEvent for ThingEvent {
    const TYPE: EventType = EventType::of("things:stock:thing:changed");
    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

const EV_CREATED: EventType = EventType::of("things:stock:thing:created");
const EV_CHANGED: EventType = EventType::of("things:stock:thing:changed");
const EV_REMOVED: EventType = EventType::of("things:stock:thing:removed");

#[derive(Default)]
struct State {
    trace: Vec<String>,
    attempt: usize,
    faults: BTreeMap<String, BTreeMap<usize, String>>,
    events: Vec<(String, String)>,
    audits: Vec<(String, String, String)>,
}

impl State {
    fn record(&mut self, phase: &str) {
        if phase == "validate" {
            self.attempt += 1;
        }
        self.trace.push(phase.to_owned());
    }

    fn fault_on(&self, kind: &str) -> Option<String> {
        self.faults
            .get(kind)
            .and_then(|m| m.get(&self.attempt))
            .cloned()
    }
}

#[derive(Clone)]
struct RecordingSink {
    state: Arc<Mutex<State>>,
}

impl Sink for RecordingSink {
    fn write_events<'a>(
        &'a self,
        _tx: &'a mut Tx,
        _ctx: &'a Context,
        events: &'a [&'a dyn ErasedEvent],
    ) -> BoxFuture<'a, Result<(), SinkError>> {
        Box::pin(async move {
            let mut st = self.state.lock().unwrap();
            if st.fault_on("events").is_some() {
                return Err("injected events sink error with secret".into());
            }
            for e in events {
                let m = e.metadata();
                st.events
                    .push((m.event_type().as_str().to_owned(), m.subject().to_owned()));
            }
            Ok(())
        })
    }

    fn write_audit<'a>(
        &'a self,
        _tx: &'a mut Tx,
        entry: &'a AuditEntry,
    ) -> BoxFuture<'a, Result<(), SinkError>> {
        Box::pin(async move {
            let mut st = self.state.lock().unwrap();
            if st.fault_on("audit").is_some() {
                return Err("injected audit sink error with secret".into());
            }
            st.audits.push((
                entry.entity_type.clone(),
                entry.entity_id.clone(),
                entry.operation.clone(),
            ));
            Ok(())
        })
    }
}

#[derive(Clone)]
struct ThingRepo {
    state: Arc<Mutex<State>>,
    side: PgPool,
}

impl ThingRepo {
    fn persist_fault(&self) -> Result<(), DbError> {
        let st = self.state.lock().unwrap();
        if let Some(code) = st.fault_on("sqlState") {
            return Err(DbError::Database(Box::new(FakePgError(code))));
        }
        if st.fault_on("persistError").is_some() {
            return Err(DbError::Protocol(
                "injected persist error with secret text".to_owned(),
            ));
        }
        Ok(())
    }

    async fn bump_concurrent(&self, id: &str) {
        let do_bump = self
            .state
            .lock()
            .unwrap()
            .fault_on("concurrentWrite")
            .is_some();
        if do_bump {
            sqlx::query("UPDATE thing SET version = version + 1 WHERE id = $1")
                .bind(id)
                .execute(&self.side)
                .await
                .unwrap();
        }
    }
}

#[derive(Debug)]
struct FakePgError(String);

impl Display for FakePgError {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        write!(f, "injected SQLSTATE {}", self.0)
    }
}

impl StdError for FakePgError {}

impl DatabaseError for FakePgError {
    fn message(&self) -> &str {
        "injected"
    }
    fn code(&self) -> Option<Cow<'_, str>> {
        Some(Cow::Borrowed(&self.0))
    }
    fn as_error(&self) -> &(dyn StdError + Send + Sync + 'static) {
        self
    }
    fn as_error_mut(&mut self) -> &mut (dyn StdError + Send + Sync + 'static) {
        self
    }
    fn into_error(self: Box<Self>) -> Box<dyn StdError + Send + Sync + 'static> {
        self
    }
    fn kind(&self) -> ErrorKind {
        ErrorKind::Other
    }
}

impl Repository<Thing> for ThingRepo {
    async fn find(
        &self,
        db: &Reader<'_>,
        client: &ClientId,
        id: &String,
    ) -> Result<Option<Loaded<Thing>>, DbError> {
        let row: Option<(String, String, i64, String, Option<String>)> = sqlx::query_as(
            "SELECT id, client_id, version, name, code FROM thing WHERE id = $1 AND client_id = $2",
        )
        .bind(id)
        .bind(client.as_str())
        .fetch_optional(&mut *db.conn().await?)
        .await?;
        Ok(row.map(|(id, c, v, name, code)| {
            Loaded::new(
                ClientId::new(c).unwrap(),
                seroni_usecase::Version::stored(v).unwrap(),
                Thing { id, name, code },
            )
        }))
    }

    async fn insert(&self, tx: &mut Tx, client: &ClientId, a: &Thing) -> Result<(), DbError> {
        self.persist_fault()?;
        sqlx::query(
            "INSERT INTO thing (id, client_id, version, name, code) VALUES ($1,$2,1,$3,$4)",
        )
        .bind(&a.id)
        .bind(client.as_str())
        .bind(&a.name)
        .bind(&a.code)
        .execute(tx.conn())
        .await?;
        Ok(())
    }

    async fn update(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        a: &Thing,
        v: VersionCheck,
    ) -> Result<u64, DbError> {
        self.bump_concurrent(&a.id).await;
        self.persist_fault()?;
        let res = sqlx::query(
            "UPDATE thing SET name = $1, code = $2, version = $3 WHERE id = $4 AND client_id = $5 AND version = $6",
        )
        .bind(&a.name)
        .bind(&a.code)
        .bind(v.next.get())
        .bind(&a.id)
        .bind(client.as_str())
        .bind(v.expected.get())
        .execute(tx.conn())
        .await?;
        Ok(res.rows_affected())
    }

    async fn delete(
        &self,
        tx: &mut Tx,
        client: &ClientId,
        a: &Thing,
        v: VersionCheck,
    ) -> Result<u64, DbError> {
        self.bump_concurrent(&a.id).await;
        self.persist_fault()?;
        let res =
            sqlx::query("DELETE FROM thing WHERE id = $1 AND client_id = $2 AND version = $3")
                .bind(&a.id)
                .bind(client.as_str())
                .bind(v.expected.get())
                .execute(tx.conn())
                .await?;
        Ok(res.rows_affected())
    }
}

#[derive(Clone)]
struct Cmd {
    op: String,
    id: String,
    name: Option<String>,
    code: Option<String>,
}

struct Spec {
    validate: String,
    authorize: String,
    load: String,
    authorize_loaded: String,
    execute: String,
    policy: ConflictPolicy,
}

struct ScnUc {
    spec: Spec,
    state: Arc<Mutex<State>>,
    repo: ThingRepo,
    ids: Ids,
    clock: Arc<FixedClock>,
}

impl ScnUc {
    fn ev(&self, ctx: &Context, ty: EventType, id: &str) -> ThingEvent {
        ThingEvent {
            meta: EventMetadata::new(
                self.ids.generate(),
                ty,
                id,
                seroni_core::Clock::now(&*self.clock),
                ctx,
            ),
            id: id.to_owned(),
        }
    }

    fn apply_loaded<'a>(
        &'a self,
        ctx: &Context,
        cmd: &Cmd,
        loaded: Loaded<Thing>,
    ) -> Plan<'a, ThingEvent> {
        let mut t = loaded.get().clone();
        if self.spec.execute == "crossClient" {
            let other = Loaded::new(ClientId::new("other").unwrap(), loaded.version(), t);
            return Plan::save(other, &self.repo, self.ev(ctx, EV_CHANGED, &cmd.id));
        }
        if self.spec.execute == "crossClientDelete" {
            let other = Loaded::new(
                ClientId::new("other").unwrap(),
                seroni_usecase::Version::stored(1).unwrap(),
                t,
            );
            return Plan::delete(other, &self.repo, self.ev(ctx, EV_REMOVED, &cmd.id));
        }
        if cmd.op == "remove" {
            return Plan::delete(loaded, &self.repo, self.ev(ctx, EV_REMOVED, &cmd.id));
        }
        if let Some(n) = &cmd.name {
            t.name.clone_from(n);
        }
        if let Some(c) = &cmd.code {
            t.code = Some(c.clone());
        }
        Plan::save(
            loaded.map(|_| t),
            &self.repo,
            self.ev(ctx, EV_CHANGED, &cmd.id),
        )
    }

    fn do_validate(&self) -> Result<(), UseCaseError> {
        self.state.lock().unwrap().record("validate");
        match self.spec.validate.as_str() {
            "refuse" => Err(UseCaseError::validation(
                ErrorCode::of("NAME_REQUIRED"),
                "A name is required.",
            )),
            "throw" => panic!("validate blew up: secret text"),
            _ => Ok(()),
        }
    }

    fn do_authorize(&self) -> Result<Grant, UseCaseError> {
        self.state.lock().unwrap().record("authorize");
        match self.spec.authorize.as_str() {
            "refuse" => Err(UseCaseError::authorization(
                ErrorCode::of("FORBIDDEN_OP"),
                "Not allowed.",
            )),
            "throw" => panic!("authorize blew up: secret text"),
            _ => Ok(Grant::public()),
        }
    }
}

impl UseCase for ScnUc {
    const NAME: UseCaseName = UseCaseName::of("scenario");
    type Command = Cmd;
    type Event = ThingEvent;

    fn validate(&self, _ctx: &Context, _cmd: &Self::Command) -> Result<(), UseCaseError> {
        self.do_validate()
    }

    async fn authorize(
        &self,
        _ctx: &Context,
        _cmd: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        self.do_authorize()
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        self.state.lock().unwrap().record("execute");
        match self.spec.execute.as_str() {
            "throw" => panic!("execute blew up: secret text"),
            "reject" => {
                return Err(UseCaseError::business_rule(
                    ErrorCode::of("REJECTED"),
                    "Rejected.",
                ));
            }
            _ => {}
        }
        match cmd.op.as_str() {
            "create" => {
                if self.spec.execute == "createThenClash" {
                    let first = Thing {
                        id: "c1".to_owned(),
                        name: "first".to_owned(),
                        code: Some("CLASH-1".to_owned()),
                    };
                    let second = Thing {
                        id: "c2".to_owned(),
                        name: "second".to_owned(),
                        code: cmd.code.clone(),
                    };
                    return Ok(Plan::save(
                        Fresh::new(ctx, first),
                        &self.repo,
                        self.ev(ctx, EV_CREATED, "c1"),
                    )
                    .and_save(
                        Fresh::new(ctx, second),
                        &self.repo,
                        self.ev(ctx, EV_CREATED, "c2"),
                    ));
                }
                let t = Thing {
                    id: cmd.id.clone(),
                    name: cmd.name.clone().unwrap_or_default(),
                    code: cmd.code.clone(),
                };
                return Ok(Plan::save(
                    Fresh::new(ctx, t),
                    &self.repo,
                    self.ev(ctx, EV_CREATED, &cmd.id),
                ));
            }
            "emit" => {
                self.state.lock().unwrap().record("find");
                let found = self.repo.find(db, ctx.client(), &cmd.id).await?;
                if found.is_none() {
                    return Err(UseCaseError::not_found(
                        ErrorCode::of("THING_NOT_FOUND"),
                        "No such thing.",
                    ));
                }
                return Ok(Plan::emit(self.ev(ctx, EV_CHANGED, &cmd.id)));
            }
            _ => {}
        }
        if self.spec.execute.starts_with("crossClient") {
            let fake = Loaded::new(
                ctx.client().clone(),
                seroni_usecase::Version::stored(1).unwrap(),
                Thing {
                    id: cmd.id.clone(),
                    name: cmd.name.clone().unwrap_or_default(),
                    code: cmd.code.clone(),
                },
            );
            return Ok(self.apply_loaded(ctx, &cmd, fake));
        }
        self.state.lock().unwrap().record("find");
        let Some(loaded) = self.repo.find(db, ctx.client(), &cmd.id).await? else {
            return Err(UseCaseError::not_found(
                ErrorCode::of("THING_NOT_FOUND"),
                "No such thing.",
            ));
        };
        Ok(self.apply_loaded(ctx, &cmd, loaded))
    }
}

impl LoadedUseCase for ScnUc {
    const NAME: UseCaseName = UseCaseName::of("scenario");
    type Command = Cmd;
    type Event = ThingEvent;
    type Record = Loaded<Thing>;

    fn validate(&self, _ctx: &Context, _cmd: &Self::Command) -> Result<(), UseCaseError> {
        self.do_validate()
    }

    async fn authorize(
        &self,
        _ctx: &Context,
        _cmd: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        self.do_authorize()
    }

    async fn load<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        db: &'a Reader<'_>,
    ) -> Result<Option<Self::Record>, UseCaseError> {
        self.state.lock().unwrap().record("load");
        if self.spec.load == "throw" {
            panic!("load blew up: secret text");
        }
        Ok(self.repo.find(db, ctx.client(), &cmd.id).await?)
    }

    fn when_missing(&self) -> UseCaseError {
        UseCaseError::not_found(ErrorCode::of("THING_NOT_FOUND"), "No such thing.")
    }

    async fn authorize_loaded<'a>(
        &'a self,
        _ctx: &'a Context,
        _cmd: Authorized<'a, Self::Command>,
        record: &'a Self::Record,
    ) -> Result<Grant, UseCaseError> {
        if self.spec.authorize_loaded == "none" {
            return Ok(Grant::no_record_check());
        }
        self.state.lock().unwrap().record("authorizeLoaded");
        match self.spec.authorize_loaded.as_str() {
            "refuse" => Err(UseCaseError::authorization(
                ErrorCode::of("LOCKED"),
                "The thing is locked.",
            )),
            "hide" => Err(self.when_missing()),
            "throw" => panic!("authorizeLoaded blew up: secret text"),
            _ => {
                if record.get().name == "locked" {
                    Err(UseCaseError::authorization(
                        ErrorCode::of("LOCKED"),
                        "The thing is locked.",
                    ))
                } else {
                    Ok(Grant::allowed())
                }
            }
        }
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        record: Self::Record,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        self.state.lock().unwrap().record("execute");
        match self.spec.execute.as_str() {
            "throw" => panic!("execute blew up: secret text"),
            "reject" => {
                return Err(UseCaseError::business_rule(
                    ErrorCode::of("REJECTED"),
                    "Rejected.",
                ));
            }
            _ => {}
        }
        Ok(self.apply_loaded(ctx, &cmd, record))
    }
}

fn parse_cmd(v: &Value) -> Cmd {
    Cmd {
        op: v["op"].as_str().unwrap_or_default().to_owned(),
        id: v["id"].as_str().unwrap_or_default().to_owned(),
        name: v["name"].as_str().map(str::to_owned),
        code: v["code"].as_str().map(str::to_owned),
    }
}

async fn query_things(pool: &PgPool) -> Vec<String> {
    let rows: Vec<(String, String, i64, String, String)> = sqlx::query_as(
        "SELECT id, client_id, version, name, coalesce(code, '-') FROM thing ORDER BY id",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    rows.into_iter()
        .map(|(id, c, v, n, code)| format!("{id}|{c}|{v}|{n}|{code}"))
        .collect()
}

#[tokio::test]
async fn scenarios_match_java_and_go() {
    let doc = json("usecase/scenarios.json");
    let scenarios = doc["scenarios"].as_array().unwrap();
    let mut ran = 0usize;
    for case in scenarios {
        let name = case["name"].as_str().unwrap();
        // Skip Java-only scenarios that cannot occur in Rust (Thread.interrupt during wait;
        // passing an autocommit JDBC connection to Tx.of).
        let faults = case["faults"].as_array().unwrap();
        if faults
            .iter()
            .any(|f| f["kind"].as_str() == Some("interrupt"))
            || case["expect"].get("throws").is_some_and(|v| !v.is_null())
        {
            continue;
        }
        ran += 1;

        let pool = common::fresh().await;
        pool.execute(SCENARIO_TABLE_SQL).await.unwrap();
        for row in case["prior"].as_array().unwrap() {
            let f: Vec<&str> = row.as_str().unwrap().split('|').collect();
            let code = if f[4] == "-" { None } else { Some(f[4]) };
            let ver: i64 = f[2].parse().unwrap();
            sqlx::query(
                "INSERT INTO thing (id, client_id, version, name, code) VALUES ($1,$2,$3,$4,$5)",
            )
            .bind(f[0])
            .bind(f[1])
            .bind(ver)
            .bind(f[3])
            .bind(code)
            .execute(&pool)
            .await
            .unwrap();
        }

        let mut fault_map: BTreeMap<String, BTreeMap<usize, String>> = BTreeMap::new();
        for f in faults {
            let kind = f["kind"].as_str().unwrap().to_owned();
            let st_val = f["state"].as_str().unwrap_or_default().to_owned();
            let entry = fault_map.entry(kind).or_default();
            for a in f["attempts"].as_array().unwrap() {
                entry.insert(
                    usize::try_from(a.as_u64().unwrap()).unwrap(),
                    st_val.clone(),
                );
            }
        }

        let state = Arc::new(Mutex::new(State {
            faults: fault_map.clone(),
            ..State::default()
        }));
        let uc_json = &case["useCase"];
        let conflict = &uc_json["conflict"];
        let policy = if conflict["policy"].as_str() == Some("retry") {
            let max_attempts = u8::try_from(conflict["maxAttempts"].as_u64().unwrap()).unwrap();
            let backoff_ms = conflict["backoffMs"].as_u64().unwrap_or(5);
            ConflictPolicy::retry(max_attempts, Duration::from_millis(backoff_ms))
        } else {
            ConflictPolicy::Fail
        };

        let clock = Arc::new(FixedClock::at("2026-10-18T12:00:00Z".parse().unwrap()));
        let ids = Ids::new(clock.clone());
        let db = Db::from_pool("main", pool.clone(), true);
        let sink = Arc::new(RecordingSink {
            state: Arc::clone(&state),
        });
        let runner =
            UseCases::with_sink(db.clone(), sink, clock.clone(), &Metrics::noop()).unwrap();
        let uc = ScnUc {
            spec: Spec {
                validate: uc_json["validate"].as_str().unwrap().to_owned(),
                authorize: uc_json["authorize"].as_str().unwrap().to_owned(),
                load: uc_json["load"].as_str().unwrap().to_owned(),
                authorize_loaded: uc_json["authorizeLoaded"].as_str().unwrap().to_owned(),
                execute: uc_json["execute"].as_str().unwrap().to_owned(),
                policy,
            },
            state: Arc::clone(&state),
            repo: ThingRepo {
                state: Arc::clone(&state),
                side: pool.clone(),
            },
            ids,
            clock,
        };

        let ctx = Context::new(ClientId::new(case["client"].as_str().unwrap()).unwrap())
            .with_principal(PrincipalId::new("usr_1").unwrap());
        let cmd = parse_cmd(&case["command"]);
        let is_loaded = uc.spec.load != "none";

        if fault_map.contains_key("begin") {
            pool.close().await;
        }

        let join = case.get("join").filter(|v| !v.is_null());
        let (outcome, attempts_got, trace_got) = if let Some(j) = join {
            let mut tx = db.begin_read_committed().await.unwrap();
            if j["callerInsert"].as_bool().unwrap_or(false) {
                sqlx::query("INSERT INTO thing (id, client_id, version, name, code) VALUES ('mine','acme',1,'callers','C-1')")
                    .execute(tx.conn())
                    .await
                    .unwrap();
            }
            let first = if is_loaded {
                runner
                    .run_loaded_joined_with(&uc, &ctx, cmd, &mut tx, uc.spec.policy)
                    .await
            } else {
                runner
                    .run_joined_with(&uc, &ctx, cmd, &mut tx, uc.spec.policy)
                    .await
            };
            let (attempts_got, trace_got) = {
                let st = state.lock().unwrap();
                (st.attempt, st.trace.clone())
            };
            if let Some(seen_exp) = case["expect"]["seenByOthersBeforeEnd"].as_array() {
                let seen_now = query_things(&pool).await;
                let exp: Vec<String> = seen_exp
                    .iter()
                    .map(|v| v.as_str().unwrap().to_owned())
                    .collect();
                assert_eq!(seen_now, exp, "{name}: seenByOthersBeforeEnd");
            }
            if let Some(fu) = j.get("followUp").filter(|v| !v.is_null()) {
                let before_ev = state.lock().unwrap().events.len();
                let fu_cmd = parse_cmd(fu);
                let fu_res = if is_loaded {
                    runner.run_loaded_joined(&uc, &ctx, fu_cmd, &mut tx).await
                } else {
                    runner.run_joined(&uc, &ctx, fu_cmd, &mut tx).await
                };
                let exp_fu = &case["expect"]["followUp"];
                assert_eq!(
                    if fu_res.is_ok() {
                        "committed"
                    } else {
                        "failed"
                    },
                    exp_fu["result"].as_str().unwrap(),
                    "{name}: followUp result"
                );
                assert_eq!(
                    state.lock().unwrap().events.len() - before_ev,
                    usize::try_from(exp_fu["events"].as_u64().unwrap()).unwrap(),
                    "{name}: followUp events"
                );
            }
            match j["end"].as_str().unwrap() {
                "commit" => tx.commit().await.unwrap(),
                "rollback" => tx.rollback().await.unwrap(),
                other => panic!("{name}: unknown join end {other}"),
            }
            (first, attempts_got, trace_got)
        } else {
            let res = if is_loaded {
                runner.run_loaded_with(&uc, &ctx, cmd, uc.spec.policy).await
            } else {
                runner.run_with(&uc, &ctx, cmd, uc.spec.policy).await
            };
            let (attempts_got, trace_got) = {
                let st = state.lock().unwrap();
                (st.attempt, st.trace.clone())
            };
            (res, attempts_got, trace_got)
        };

        let exp = &case["expect"];
        let got_result = if outcome.is_ok() {
            "committed"
        } else {
            "failed"
        };
        assert_eq!(got_result, exp["result"].as_str().unwrap(), "{name}");
        if let Err(err) = &outcome {
            let exp_err = &exp["error"];
            assert_eq!(
                err.kind().label().to_ascii_uppercase(),
                exp_err["kind"].as_str().unwrap(),
                "{name}: kind"
            );
            assert_eq!(
                err.code(),
                exp_err["code"].as_str().unwrap(),
                "{name}: code"
            );
            assert_eq!(
                u64::from(err.http_status()),
                exp_err["httpStatus"].as_u64().unwrap(),
                "{name}: status"
            );
            assert!(
                !err.message().contains("secret"),
                "{name}: message leaked cause"
            );
            if let Some(exp_details) = exp_err["details"].as_object() {
                for (k, v) in exp_details {
                    assert_eq!(
                        err.details().get(k).map(String::as_str),
                        v.as_str(),
                        "{name}: detail {k}"
                    );
                }
            }
        }
        assert_eq!(
            attempts_got,
            usize::try_from(exp["attempts"].as_u64().unwrap()).unwrap(),
            "{name}: attempts"
        );
        let exp_trace: Vec<String> = exp["trace"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap().to_owned())
            .collect();
        assert_eq!(trace_got, exp_trace, "{name}: trace");

        if !fault_map.contains_key("begin") {
            let things_now = query_things(&pool).await;
            let exp_things: Vec<String> = exp["things"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| v.as_str().unwrap().to_owned())
                .collect();
            assert_eq!(things_now, exp_things, "{name}: things");
        }
    }
    assert!(
        ran >= 50,
        "expected at least 50 scenarios to run, ran {ran}"
    );
}

#[tokio::test]
async fn no_change_append_and_grant_helpers() {
    let pool = common::fresh().await;
    pool.execute("CREATE TABLE thing (id text PRIMARY KEY, client_id text, version bigint, name text, code text); CREATE TABLE log_row (msg text);")
        .await
        .unwrap();
    let db = Db::from_pool("main", pool.clone(), true);
    let clock = Arc::new(FixedClock::at("2026-10-18T12:00:00Z".parse().unwrap()));
    let ids = Ids::new(clock.clone());
    let events = Events::new(clock.clone(), ids.clone());
    let metrics = Metrics::memory(100).unwrap();
    let sink = Arc::new(RecordingSink {
        state: Arc::new(Mutex::new(State::default())),
    });
    let runner = UseCases::with_sink(db.clone(), sink, clock, &metrics).unwrap();

    // Grant::require and Grant::require_service
    let perm = Permission::new("orders:sales:order:write").unwrap();
    let user_ctx = Context::new(ClientId::new("acme").unwrap())
        .with_principal_of_kind(PrincipalId::new("u1").unwrap(), PrincipalKind::User)
        .with_permissions([Permission::new("orders:sales:*:write").unwrap()]);
    assert!(Grant::require(&user_ctx, &perm).is_ok());
    assert!(Grant::require_service(&user_ctx).is_err());

    let svc_ctx = Context::service(
        ClientId::new("acme").unwrap(),
        PrincipalId::new("svc-1").unwrap(),
    );
    assert!(Grant::require_service(&svc_ctx).is_ok());
    assert!(Grant::require(&svc_ctx, &perm).is_err());

    // NoChange use case
    struct NoOpUc;
    impl UseCase for NoOpUc {
        const NAME: UseCaseName = UseCaseName::of("no-op");
        type Command = ();
        type Event = ThingEvent;
        async fn authorize(
            &self,
            _ctx: &Context,
            _cmd: Valid<'_, ()>,
        ) -> Result<Grant, UseCaseError> {
            Ok(Grant::public())
        }
        async fn execute<'a>(
            &'a self,
            _ctx: &'a Context,
            _cmd: Authorized<'a, ()>,
            _db: &'a Reader<'_>,
        ) -> Result<Plan<'a, ThingEvent>, UseCaseError> {
            Ok(Plan::no_change_because("already-done"))
        }
    }
    let committed = runner.run(&NoOpUc, &user_ctx, ()).await.unwrap();
    assert!(!committed.is_changed());
    assert!(committed.event().is_none());
    assert_eq!(committed.no_change_reason(), Some("already-done"));

    // Append-only plan is refused with APPEND_ONLY_PLAN
    struct LogAppender;
    impl Appender<String> for LogAppender {
        fn append<'a>(
            &'a self,
            tx: &'a mut Tx,
            row: &'a String,
        ) -> BoxFuture<'a, Result<(), DbError>> {
            Box::pin(async move {
                sqlx::query("INSERT INTO log_row (msg) VALUES ($1)")
                    .bind(row)
                    .execute(tx.conn())
                    .await?;
                Ok(())
            })
        }
    }
    struct AppendOnlyUc {
        events: Events,
        appender: LogAppender,
    }
    impl UseCase for AppendOnlyUc {
        const NAME: UseCaseName = UseCaseName::of("append-only");
        type Command = ();
        type Event = ThingEvent;
        async fn authorize(
            &self,
            _ctx: &Context,
            _cmd: Valid<'_, ()>,
        ) -> Result<Grant, UseCaseError> {
            Ok(Grant::public())
        }
        async fn execute<'a>(
            &'a self,
            ctx: &'a Context,
            _cmd: Authorized<'a, ()>,
            _db: &'a Reader<'_>,
        ) -> Result<Plan<'a, ThingEvent>, UseCaseError> {
            let ev = ThingEvent {
                meta: self.events.metadata::<ThingEvent>(ctx, "t1"),
                id: "t1".to_owned(),
            };
            Ok(Plan::emit(ev).and_append("hello".to_owned(), &self.appender))
        }
    }
    let err = runner
        .run(
            &AppendOnlyUc {
                events,
                appender: LogAppender,
            },
            &user_ctx,
            (),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code(), "APPEND_ONLY_PLAN");
}
