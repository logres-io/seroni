//! `conformance/migrations/client-settings.json` and `conformance/settings/client-settings.json`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[allow(dead_code)]
mod common;

use std::collections::HashMap;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json as json_val};
use seroni_client_settings::{
    ClientSetting, ClientSettings, ClientSettingsError, ClientSettingsRepository,
    ClientSettingsStore, is_valid_key, migration_set,
};
use seroni_conformance::json;
use seroni_core::metrics::Metrics;
use seroni_core::{BoxFuture, ClientId, Context, FixedClock, Ids};
use seroni_db::{Db, Reader, Tx};
use seroni_usecase::{
    AuditEntry, Authorized, DomainEvent, ErasedEvent, EventMetadata, EventType, Fresh, Grant,
    Loaded, Plan, Repository, Sink, SinkError, UseCase, UseCaseError, UseCaseName, UseCases, Valid,
};
use sqlx::{Executor, PgPool};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[allow(clippy::upper_case_acronyms)]
enum Mode {
    MANUAL,
    AUTO,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
struct Sla {
    low: i32,
    normal: i32,
    high: i32,
    urgent: i32,
}

struct Catalog {
    big: ClientSetting<i64>,
    flag: ClientSetting<bool>,
    limit: ClientSetting<i32>,
    mode: ClientSetting<Mode>,
    prefix: ClientSetting<String>,
    ratio: ClientSetting<f64>,
    sla: ClientSetting<Sla>,
    tags: ClientSetting<Vec<String>>,
}

impl Catalog {
    fn new() -> Self {
        Self {
            big: ClientSetting::new("counter.big", 0_i64).unwrap(),
            flag: ClientSetting::new("ui.beta", false).unwrap(),
            limit: ClientSetting::new("api.limit", 100_i32).unwrap(),
            mode: ClientSetting::new("billing.mode", Mode::MANUAL).unwrap(),
            prefix: ClientSetting::new("invoice.prefix", "INV-".to_owned()).unwrap(),
            ratio: ClientSetting::new("tax.ratio", 0.2_f64).unwrap(),
            sla: ClientSetting::new(
                "tickets.sla",
                Sla {
                    low: 2880,
                    normal: 1440,
                    high: 480,
                    urgent: 60,
                },
            )
            .unwrap()
            .with_rule(|s| {
                for m in [s.low, s.normal, s.high, s.urgent] {
                    if !(1..=43200).contains(&m) {
                        return Some("Each time is 1 to 43200 minutes.".to_owned());
                    }
                }
                if !(s.urgent <= s.high && s.high <= s.normal && s.normal <= s.low) {
                    return Some("A more urgent ticket cannot be given more time.".to_owned());
                }
                None
            }),
            tags: ClientSetting::new("ticket.tags", Vec::<String>::new()).unwrap(),
        }
    }

    fn get_json(&self, s: &ClientSettings, name: &str) -> Result<Value, ClientSettingsError> {
        match name {
            "big" => Ok(json_val!(s.get(&self.big)?)),
            "flag" => Ok(json_val!(s.get(&self.flag)?)),
            "limit" => Ok(json_val!(s.get(&self.limit)?)),
            "mode" => Ok(json_val!(s.get(&self.mode)?)),
            "prefix" => Ok(json_val!(s.get(&self.prefix)?)),
            "ratio" => Ok(json_val!(s.get(&self.ratio)?)),
            "sla" => Ok(json_val!(s.get(&self.sla)?)),
            "tags" => Ok(json_val!(s.get(&self.tags)?)),
            other => panic!("unknown setting {other}"),
        }
    }

    fn with_json(
        &self,
        s: &ClientSettings,
        name: &str,
        val: &Value,
    ) -> Result<ClientSettings, ClientSettingsError> {
        match name {
            "big" => s.with(
                &self.big,
                &serde_json::from_value::<i64>(val.clone()).unwrap(),
            ),
            "flag" => s.with(
                &self.flag,
                &serde_json::from_value::<bool>(val.clone()).unwrap(),
            ),
            "limit" => s.with(
                &self.limit,
                &serde_json::from_value::<i32>(val.clone()).unwrap(),
            ),
            "mode" => s.with(
                &self.mode,
                &serde_json::from_value::<Mode>(val.clone()).unwrap(),
            ),
            "prefix" => s.with(
                &self.prefix,
                &serde_json::from_value::<String>(val.clone()).unwrap(),
            ),
            "ratio" => s.with(
                &self.ratio,
                &serde_json::from_value::<f64>(val.clone()).unwrap(),
            ),
            "sla" => s.with(
                &self.sla,
                &serde_json::from_value::<Sla>(val.clone()).unwrap(),
            ),
            "tags" => s.with(
                &self.tags,
                &serde_json::from_value::<Vec<String>>(val.clone()).unwrap(),
            ),
            other => panic!("unknown setting {other}"),
        }
    }

    fn without_by_name(&self, s: &ClientSettings, name: &str) -> ClientSettings {
        match name {
            "big" => s.without(&self.big),
            "flag" => s.without(&self.flag),
            "limit" => s.without(&self.limit),
            "mode" => s.without(&self.mode),
            "prefix" => s.without(&self.prefix),
            "ratio" => s.without(&self.ratio),
            "sla" => s.without(&self.sla),
            "tags" => s.without(&self.tags),
            other => panic!("unknown setting {other}"),
        }
    }

    fn check_json(&self, name: &str, val: &Value) -> Option<String> {
        match name {
            "sla" => self
                .sla
                .check(&serde_json::from_value::<Sla>(val.clone()).unwrap()),
            _ => None,
        }
    }
}

#[derive(Debug, Serialize)]
struct SavedEvent {
    #[serde(skip)]
    meta: EventMetadata,
}

impl DomainEvent for SavedEvent {
    const TYPE: EventType = EventType::of("settings:client:settings:saved");
    fn metadata(&self) -> &EventMetadata {
        &self.meta
    }
}

struct NoopSink;
impl Sink for NoopSink {
    fn write_events<'a>(
        &'a self,
        _tx: &'a mut Tx,
        _ctx: &'a Context,
        _events: &'a [&'a dyn ErasedEvent],
    ) -> BoxFuture<'a, Result<(), SinkError>> {
        Box::pin(async { Ok(()) })
    }
    fn write_audit<'a>(
        &'a self,
        _tx: &'a mut Tx,
        _entry: &'a AuditEntry,
    ) -> BoxFuture<'a, Result<(), SinkError>> {
        Box::pin(async { Ok(()) })
    }
}

enum SaveCmd {
    Insert(ClientSettings),
    Update(Loaded<ClientSettings>, ClientSettings),
}

struct SaveSettingsUc {
    ids: Ids,
    clock: Arc<FixedClock>,
    repo: ClientSettingsRepository,
}

impl UseCase for SaveSettingsUc {
    const NAME: UseCaseName = UseCaseName::of("save-client-settings");
    type Command = SaveCmd;
    type Event = SavedEvent;

    fn validate(&self, _ctx: &Context, _cmd: &Self::Command) -> Result<(), UseCaseError> {
        Ok(())
    }

    async fn authorize(
        &self,
        _ctx: &Context,
        _valid: Valid<'_, Self::Command>,
    ) -> Result<Grant, UseCaseError> {
        Ok(Grant::allowed())
    }

    async fn execute<'a>(
        &'a self,
        ctx: &'a Context,
        cmd: Authorized<'a, Self::Command>,
        _db: &'a Reader<'_>,
    ) -> Result<Plan<'a, Self::Event>, UseCaseError> {
        let ev = SavedEvent {
            meta: EventMetadata::new(
                self.ids.generate(),
                SavedEvent::TYPE,
                ctx.client().as_str(),
                seroni_core::Clock::now(&*self.clock),
                ctx,
            ),
        };
        let plan = match &*cmd {
            SaveCmd::Insert(agg) => Plan::save(Fresh::new(ctx, agg.clone()), &self.repo, ev),
            SaveCmd::Update(loaded, next) => {
                Plan::save(loaded.clone().map(|_| next.clone()), &self.repo, ev)
            }
        };
        Ok(plan)
    }
}

#[tokio::test]
async fn client_settings_migration_and_vectors() {
    let doc = json("settings/client-settings.json");
    for k in doc["keys"].as_array().unwrap() {
        assert_eq!(
            is_valid_key(k["key"].as_str().unwrap()),
            k["accepted"].as_bool().unwrap(),
            "key {k}"
        );
    }

    let pool =
        common::java_migrated_database(&[(migration_set(), "migrations/client-settings.json")])
            .await;
    let db = Db::from_pool("main", pool.clone(), true);

    let catalog = Catalog::new();
    let clock = Arc::new(FixedClock::at("2026-10-18T12:00:00Z".parse().unwrap()));
    let ids = Ids::new(clock.clone());
    let metrics = Metrics::noop();
    let usecases =
        UseCases::with_sink(db.clone(), Arc::new(NoopSink), clock.clone(), &metrics).unwrap();
    let store = ClientSettingsStore::new(db.clone());
    let uc = SaveSettingsUc {
        ids,
        clock,
        repo: ClientSettingsRepository,
    };

    for script in doc["scripts"].as_array().unwrap() {
        let name = script["name"].as_str().unwrap();
        pool.execute("TRUNCATE fw_client_settings").await.unwrap();

        let mut named: HashMap<String, (Option<Loaded<ClientSettings>>, ClientSettings)> =
            HashMap::new();
        let ops = script["ops"].as_array().unwrap();
        let exps = script["expect"].as_array().unwrap();
        assert_eq!(ops.len(), exps.len(), "{name}");

        for (i, (op, exp)) in ops.iter().zip(exps).enumerate() {
            let ok_expected = exp["ok"].as_bool().unwrap();
            match op["op"].as_str().unwrap() {
                "get" => {
                    let cid = ClientId::try_from(op["client"].as_str().unwrap()).unwrap();
                    let loaded = store.load(&cid).await.unwrap();
                    let res = catalog.get_json(&loaded, op["setting"].as_str().unwrap());
                    let is_java_leniency = op
                        .get("note")
                        .and_then(Value::as_str)
                        .is_some_and(|n| n.contains("recorded as a Java leniency"));
                    if is_java_leniency {
                        let err = res.expect_err(&format!("{name} op #{i} (strict decode)"));
                        let msg = err.to_string();
                        assert!(msg.contains(op["client"].as_str().unwrap()), "{msg}");
                    } else if ok_expected {
                        assert!(json_eq(&res.unwrap(), &exp["value"]), "{name} op #{i}");
                    } else {
                        let err = res.expect_err(&format!("{name} op #{i}"));
                        let msg = err.to_string();
                        assert!(msg.contains(op["client"].as_str().unwrap()), "{msg}");
                    }
                }
                "load" => {
                    let cid = ClientId::try_from(op["client"].as_str().unwrap()).unwrap();
                    let id = cid.as_str().to_owned();
                    let found = ClientSettingsRepository
                        .find(&db.reader(), &cid, &id)
                        .await
                        .unwrap();
                    let agg = found
                        .as_ref()
                        .map_or_else(|| ClientSettings::empty(cid), |l| l.get().clone());
                    named.insert(op["as"].as_str().unwrap().to_owned(), (found, agg));
                    assert!(ok_expected, "{name} op #{i}");
                }
                "with" => {
                    let key = op["as"].as_str().unwrap();
                    let (loaded, agg) = named.get(key).unwrap().clone();
                    let res =
                        catalog.with_json(&agg, op["setting"].as_str().unwrap(), &op["value"]);
                    if ok_expected {
                        named.insert(key.to_owned(), (loaded, res.unwrap()));
                    } else {
                        assert!(res.is_err(), "{name} op #{i}");
                    }
                }
                "without" => {
                    let key = op["as"].as_str().unwrap();
                    let (loaded, agg) = named.get(key).unwrap().clone();
                    let next = catalog.without_by_name(&agg, op["setting"].as_str().unwrap());
                    named.insert(key.to_owned(), (loaded, next));
                    assert!(ok_expected, "{name} op #{i}");
                }
                "set" => {
                    let cid = ClientId::try_from(op["client"].as_str().unwrap()).unwrap();
                    let id = cid.as_str().to_owned();
                    let found = ClientSettingsRepository
                        .find(&db.reader(), &cid, &id)
                        .await
                        .unwrap();
                    let cur = found
                        .as_ref()
                        .map_or_else(|| ClientSettings::empty(cid.clone()), |l| l.get().clone());
                    let next =
                        catalog.with_json(&cur, op["setting"].as_str().unwrap(), &op["value"]);
                    match next {
                        Err(_) => assert!(!ok_expected, "{name} op #{i}: unexpected rule failure"),
                        Ok(agg) => {
                            let cmd = match found {
                                Some(l) => SaveCmd::Update(l, agg),
                                None => SaveCmd::Insert(agg),
                            };
                            let ctx = Context::new(cid);
                            let res = usecases.run(&uc, &ctx, cmd).await;
                            assert_eq!(res.is_ok(), ok_expected, "{name} op #{i}: {res:?}");
                        }
                    }
                }
                "unset" => {
                    let cid = ClientId::try_from(op["client"].as_str().unwrap()).unwrap();
                    let id = cid.as_str().to_owned();
                    let found = ClientSettingsRepository
                        .find(&db.reader(), &cid, &id)
                        .await
                        .unwrap();
                    let cur = found
                        .as_ref()
                        .map_or_else(|| ClientSettings::empty(cid.clone()), |l| l.get().clone());
                    let agg = catalog.without_by_name(&cur, op["setting"].as_str().unwrap());
                    let cmd = match found {
                        Some(l) => SaveCmd::Update(l, agg),
                        None => SaveCmd::Insert(agg),
                    };
                    let ctx = Context::new(cid);
                    let res = usecases.run(&uc, &ctx, cmd).await;
                    assert_eq!(res.is_ok(), ok_expected, "{name} op #{i}: {res:?}");
                }
                "save" | "saveAs" => {
                    let key = op["as"].as_str().unwrap();
                    let (loaded, agg) = named.get(key).unwrap().clone();
                    let run_client = if op["op"].as_str().unwrap() == "saveAs" {
                        ClientId::try_from(op["client"].as_str().unwrap()).unwrap()
                    } else {
                        agg.client().clone()
                    };
                    let cmd = match loaded {
                        Some(l) => SaveCmd::Update(l, agg),
                        None => SaveCmd::Insert(agg),
                    };
                    let ctx = Context::new(run_client);
                    let res = usecases.run(&uc, &ctx, cmd).await;
                    assert_eq!(res.is_ok(), ok_expected, "{name} op #{i}: {res:?}");
                }
                "rawSet" => {
                    let cid = op["client"].as_str().unwrap();
                    let version = op.get("version").and_then(Value::as_i64).unwrap_or(1);
                    let json_str = serde_json::to_string(&op["settings"]).unwrap();
                    let res = sqlx::query(
                        "INSERT INTO fw_client_settings (client_id, version, settings) VALUES ($1, $2, $3::jsonb) \
                         ON CONFLICT (client_id) DO UPDATE SET version = EXCLUDED.version, settings = EXCLUDED.settings",
                    )
                    .bind(cid)
                    .bind(version)
                    .bind(json_str)
                    .execute(&pool)
                    .await;
                    assert_eq!(res.is_ok(), ok_expected, "{name} op #{i}: {res:?}");
                }
                "find" => {
                    let cid = ClientId::try_from(op["client"].as_str().unwrap()).unwrap();
                    let id = op["id"].as_str().unwrap().to_owned();
                    let found = ClientSettingsRepository
                        .find(&db.reader(), &cid, &id)
                        .await
                        .unwrap();
                    assert!(ok_expected, "{name} op #{i}");
                    assert_eq!(
                        found.is_some(),
                        exp["found"].as_bool().unwrap(),
                        "{name} op #{i}"
                    );
                }
                "check" => {
                    let msg = catalog.check_json(op["setting"].as_str().unwrap(), &op["value"]);
                    assert!(ok_expected, "{name} op #{i}");
                    let exp_problem = exp["problem"].as_str();
                    assert_eq!(msg.as_deref(), exp_problem, "{name} op #{i}");
                }
                other => panic!("unknown client-settings op {other}"),
            }
        }

        // Verify final database rows match `rows` in the vector.
        let got_rows = db_rows(&pool).await;
        let exp_rows = script["rows"].as_array().unwrap();
        assert_eq!(got_rows.len(), exp_rows.len(), "{name}: row count");
        for (g, e) in got_rows.iter().zip(exp_rows) {
            assert_eq!(g.0, e["client_id"].as_str().unwrap(), "{name}: client_id");
            assert_eq!(g.1, e["version"].as_i64().unwrap(), "{name}: version");
            assert!(
                json_eq(&g.2, &e["settings"]),
                "{name}: settings mismatch: got {} want {}",
                g.2,
                e["settings"]
            );
        }
    }
}

fn json_eq(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(na), Value::Number(nb)) => {
            if na == nb {
                return true;
            }
            match (na.as_f64(), nb.as_f64()) {
                (Some(fa), Some(fb)) => fa == fb,
                _ => false,
            }
        }
        (Value::Array(aa), Value::Array(ab)) => {
            aa.len() == ab.len() && aa.iter().zip(ab).all(|(x, y)| json_eq(x, y))
        }
        (Value::Object(oa), Value::Object(ob)) => {
            oa.len() == ob.len()
                && oa
                    .iter()
                    .all(|(k, va)| ob.get(k).is_some_and(|vb| json_eq(va, vb)))
        }
        _ => a == b,
    }
}

async fn db_rows(pool: &PgPool) -> Vec<(String, i64, Value)> {
    sqlx::query_as("SELECT client_id, version, settings FROM fw_client_settings ORDER BY client_id")
        .fetch_all(pool)
        .await
        .unwrap()
}
