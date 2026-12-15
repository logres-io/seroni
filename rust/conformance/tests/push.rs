//! Shared conformance vectors for `seroni-push` (`conformance/push/*.json`).
#![expect(
    clippy::unwrap_used,
    clippy::panic,
    reason = "conformance test harness"
)]

#[allow(dead_code)]
mod common;

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use jiff::{SignedDuration, Timestamp};
use serde_json::{Value, json as json_val};
use seroni_conformance::json;
use seroni_core::{
    ClientId, Clock, Context, FixedClock, ManualClock, MigrationSet, Permission, PrincipalId,
    ServiceError,
};
use seroni_db::{Db, PgTimestamptz, migrations};
use seroni_partitions::{PartitionManager, PassTrigger, migration_set as partitions_migration_set};
use seroni_push::{
    Credentials, Granter, HEARTBEAT_BYTES, MemoryPushLog, PUSH_MODULE_ID, PostgresPushLog,
    PushEntry, PushLog, ReplayOutcome, STREAM_START_BYTES, TicketKeys, TopicRule, encode_push_data,
    format_auth_expired_event, format_push_event, format_reset_event, format_subscribed_event,
    log_table, migration_set, replay_for, validate_topic, validate_type,
};
use sqlx::{query, query_scalar};

fn as_str_list(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|arr| arr.iter().map(|x| x.as_str().unwrap().to_owned()).collect())
        .unwrap_or_default()
}

fn context_of(v: &Value) -> Option<Context> {
    let m = v.as_object()?;
    let client = ClientId::new(m["client"].as_str().unwrap()).unwrap();
    let mut cx = Context::new(client);
    if let Some(p) = m.get("principal").and_then(Value::as_str)
        && !p.is_empty()
    {
        cx = cx.with_principal(PrincipalId::new(p).unwrap());
    }
    if let Some(perms) = m.get("permissions").and_then(Value::as_array) {
        let parsed: Vec<Permission> = perms
            .iter()
            .map(|p| Permission::new(p.as_str().unwrap()).unwrap())
            .collect();
        cx = cx.with_permissions(parsed);
    }
    Some(cx)
}

fn declare_rule(r: &Value) -> Result<TopicRule, String> {
    let pattern = r["pattern"].as_str().unwrap();
    if r.get("public").and_then(Value::as_bool) == Some(true) {
        TopicRule::public(pattern)
    } else {
        let perms = as_str_list(&r["requires"]);
        let refs: Vec<&str> = perms.iter().map(String::as_str).collect();
        TopicRule::new(pattern, &refs)
    }
}

#[test]
fn topics_vector() {
    let v = json("push/topics.json");

    for c in v["topics"].as_array().unwrap() {
        let text = if let Some(n) = c.get("topicOfLength").and_then(Value::as_u64) {
            let n = usize::try_from(n).unwrap();
            format!("orders:{}", "x".repeat(n - 7))
        } else {
            c["topic"].as_str().unwrap().to_owned()
        };
        let res = validate_topic(&text);
        let want_accepted = c["accepted"].as_bool().unwrap();
        assert_eq!(
            res.is_ok(),
            want_accepted,
            "topic {text:?}: res={res:?}, want accepted={want_accepted}"
        );
        if !want_accepted {
            assert_eq!(
                res.unwrap_err().code,
                c["code"].as_str().unwrap(),
                "topic {text:?}"
            );
        }
    }

    for c in v["types"].as_array().unwrap() {
        let text = if let Some(n) = c.get("typeOfLength").and_then(Value::as_u64) {
            "a".repeat(usize::try_from(n).unwrap())
        } else {
            c["type"].as_str().unwrap().to_owned()
        };
        let res = validate_type(&text);
        let want_accepted = c["accepted"].as_bool().unwrap();
        assert_eq!(
            res.is_ok(),
            want_accepted,
            "type {text:?}: res={res:?}, want accepted={want_accepted}"
        );
        if !want_accepted {
            assert_eq!(
                res.unwrap_err().code,
                c["code"].as_str().unwrap(),
                "type {text:?}"
            );
        }
    }

    for c in v["data"].as_array().unwrap() {
        let raw = if let Some(n) = c.get("stringOfLength").and_then(Value::as_u64) {
            format!(r#"{{"s":"{}"}}"#, "a".repeat(usize::try_from(n).unwrap()))
        } else {
            c["json"].as_str().unwrap().to_owned()
        };
        let max_bytes = usize::try_from(c["maxBytes"].as_u64().unwrap()).unwrap();
        let res = encode_push_data(&raw, max_bytes);
        if let Some(want_code) = c.get("code").and_then(Value::as_str) {
            let err = res.expect_err(&format!("data {raw} expected error {want_code}"));
            assert_eq!(err.code, want_code, "data {raw}");
        } else {
            let stored = res.unwrap_or_else(|e| panic!("data {raw}: unexpected error {e}"));
            if let Some(want_stored) = c.get("stored").and_then(Value::as_str) {
                assert_eq!(stored, want_stored, "data {raw}");
            }
        }
    }

    for c in v["patterns"].as_array().unwrap() {
        let res = declare_rule(c);
        let want_refused = c["refused"].as_bool().unwrap();
        assert_eq!(
            res.is_err(),
            want_refused,
            "pattern {}: res={res:?}, want refused={want_refused}",
            c["pattern"]
        );
    }

    for c in v["rules"].as_array().unwrap() {
        let rule = declare_rule(&c["rule"]).unwrap();
        let cx = context_of(&c["context"]);
        let topic = c["topic"].as_str().unwrap();
        let want = c["allowed"].as_bool().unwrap();
        assert_eq!(
            rule.allows(cx.as_ref(), topic),
            want,
            "rule {} context {} topic {topic}",
            c["rule"],
            c["context"]
        );
    }
}

#[test]
fn tickets_vector() {
    let v = json("push/tickets.json");
    let keys_obj = &v["keys"];
    let entry = |name: &str| {
        format!(
            "{}:{}",
            keys_obj[name]["kid"].as_str().unwrap(),
            keys_obj[name]["seed"].as_str().unwrap()
        )
    };
    let keys = TicketKeys::parse(&format!("{},{}", entry("current"), entry("previous"))).unwrap();
    assert_eq!(keys.jwks_value(), v["jwks"], "jwks mismatch");

    let granter = Granter::new(
        v["application"].as_str().unwrap(),
        Vec::new(),
        Some(keys),
        Duration::from_secs(v["maxLifetimeSeconds"].as_u64().unwrap()),
    );
    let now = Timestamp::from_second(v["now"].as_i64().unwrap()).unwrap();

    for c in v["cases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let creds = context_of(&c["context"]).map(|context| Credentials {
            context,
            proof_key: c["context"]
                .get("proofKey")
                .and_then(Value::as_str)
                .map(str::to_owned),
            expires_at: None,
        });
        let topics = as_str_list(&c["topics"]);
        let tickets = as_str_list(&c["tickets"]);
        let want = &c["expect"];

        let res = granter.decide(&topics, &tickets, creds.as_ref(), None, now);
        let checked_tickets = match &res {
            Ok(d) => &d.tickets,
            Err((_, tks, _)) => tks,
        };

        if let Some(want_err) = want.get("error").and_then(Value::as_str) {
            let (err, _, denied) = res.as_ref().expect_err(name);
            assert_eq!(err.code(), want_err, "{name}: error code");
            if let Some(want_denied) = want.get("denied") {
                let got_denied: Vec<Value> = denied
                    .iter()
                    .map(|d| json_val!({"topic": d.topic, "code": d.code}))
                    .collect();
                assert_eq!(Value::Array(got_denied), *want_denied, "{name}: denied");
            }
        } else {
            let d = res
                .as_ref()
                .unwrap_or_else(|(e, _, _)| panic!("{name}: {e}"));
            let got_denied: Vec<Value> = d
                .denied
                .iter()
                .map(|x| json_val!({"topic": x.topic, "code": x.code}))
                .collect();
            assert_eq!(json_val!(d.granted), want["granted"], "{name}: granted");
            assert_eq!(Value::Array(got_denied), want["denied"], "{name}: denied");
            assert_eq!(
                json_val!(d.client),
                want["streamClient"],
                "{name}: streamClient"
            );
            assert_eq!(
                json_val!(d.principal),
                want["principal"],
                "{name}: principal"
            );
            assert_eq!(
                d.expires_at.strftime("%Y-%m-%dT%H:%M:%SZ").to_string(),
                want["expiresAt"].as_str().unwrap(),
                "{name}: expiresAt"
            );
        }

        if let Some(want_reasons) = want.get("ticketReasons").and_then(Value::as_array) {
            let got_reasons: Vec<Value> = checked_tickets
                .iter()
                .map(|t| {
                    if t.valid {
                        Value::Null
                    } else {
                        json_val!(t.reason)
                    }
                })
                .collect();
            assert_eq!(got_reasons, *want_reasons, "{name}: ticketReasons");
        }
    }
}

#[test]
fn wire_vector() {
    let v = json("push/wire.json");
    assert_eq!(
        STREAM_START_BYTES,
        v["streamStart"]["bytes"].as_str().unwrap().as_bytes()
    );
    assert_eq!(
        HEARTBEAT_BYTES,
        v["heartbeat"]["bytes"].as_str().unwrap().as_bytes()
    );

    for c in v["events"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let inp = &c["input"];
        let got = if name.starts_with("push") {
            format_push_event(
                inp["id"].as_u64().unwrap(),
                inp["type"].as_str().unwrap(),
                inp["topic"].as_str().unwrap(),
                inp["data"].as_str().unwrap(),
            )
        } else if name.starts_with("subscribed") {
            format_subscribed_event(
                &as_str_list(&inp["granted"]),
                inp["latest"].as_u64().unwrap(),
            )
        } else if name.starts_with("reset") {
            format_reset_event(
                inp["reason"].as_str().unwrap(),
                inp["latest"].as_u64().unwrap(),
            )
        } else if name == "auth-expired" {
            format_auth_expired_event()
        } else {
            panic!("unknown wire event {name}");
        };
        assert_eq!(got, c["bytes"].as_str().unwrap(), "event {name}");
    }
}

fn outcome_to_json(outcome: ReplayOutcome) -> Value {
    match outcome {
        ReplayOutcome::Events(entries) => {
            let ids: Vec<u64> = entries.into_iter().map(|e| e.id).collect();
            json_val!({ "ids": ids })
        }
        ReplayOutcome::Reset { reason, latest } => {
            json_val!({ "reset": { "reason": reason, "id": latest } })
        }
    }
}

fn parse_last_id(v: &Value) -> Option<String> {
    match v {
        Value::Null => None,
        Value::Number(n) => Some(n.to_string()),
        Value::String(s) => Some(s.clone()),
        Value::Bool(_) | Value::Array(_) | Value::Object(_) => panic!("unexpected lastEventId {v}"),
    }
}

#[tokio::test]
async fn replay_vector_memory_and_postgres() {
    let v = json("push/replay.json");
    let trimmed = v["trimmed"].as_u64().unwrap();
    let latest = v["latest"].as_u64().unwrap();
    let logged_at = Timestamp::from_second(1_700_000_000).unwrap();

    let entries: Vec<PushEntry> = v["log"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| PushEntry {
            id: r["id"].as_u64().unwrap(),
            topic: r["topic"].as_str().unwrap().to_owned(),
            event_type: r["type"].as_str().unwrap().to_owned(),
            client: r["client"].as_str().map(str::to_owned),
            data: serde_json::to_string(&r["data"]).unwrap(),
            logged_at,
        })
        .collect();

    // 1. MemoryPushLog
    let mem = MemoryPushLog::new();
    mem.seed(entries.clone(), trimmed);
    for c in v["cases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let topics = as_str_list(&c["topics"]);
        let client = c["client"].as_str().unwrap();
        let last_id = parse_last_id(&c["lastEventId"]);
        let out = replay_for(&mem, &topics, client, last_id.as_deref())
            .await
            .unwrap();
        assert_eq!(outcome_to_json(out), c["expect"], "memory: {name}");
    }

    // 2. PostgresPushLog (A1) with real migrations and partition manager
    let pool = common::fresh().await;
    migrations::apply(
        "main",
        &pool,
        &[partitions_migration_set(), migration_set()],
    )
    .await
    .unwrap();
    let db = Db::from_pool("main", pool.clone(), false);
    let parts = PartitionManager::new(
        db.clone(),
        vec![log_table()],
        Arc::new(FixedClock::at(logged_at)),
    )
    .unwrap();
    parts.run_pass(PassTrigger::Manual, None).await.unwrap();
    for e in &entries {
        query(
            "INSERT INTO fw_push_log (id, topic, type, client, data, logged_at) \
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(i64::try_from(e.id).unwrap())
        .bind(&e.topic)
        .bind(&e.event_type)
        .bind(&e.client)
        .bind(&e.data)
        .bind(PgTimestamptz(e.logged_at))
        .execute(&pool)
        .await
        .unwrap();
    }
    query("UPDATE fw_push_log_head SET last_id = $1")
        .bind(i64::try_from(latest).unwrap())
        .execute(&pool)
        .await
        .unwrap();
    let pg = PostgresPushLog::with_partitions(db, Some(&parts)).unwrap();
    assert_eq!(PushLog::bounds(&pg).await.unwrap(), (trimmed, latest));

    for c in v["cases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let topics = as_str_list(&c["topics"]);
        let client = c["client"].as_str().unwrap();
        let last_id = parse_last_id(&c["lastEventId"]);
        let out = replay_for(&pg, &topics, client, last_id.as_deref())
            .await
            .unwrap();
        assert_eq!(outcome_to_json(out), c["expect"], "postgres: {name}");
    }
}

#[test]
fn push_migrations_match_go_byte_for_byte() {
    let go_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../go/push/migrations");
    let set = migration_set();
    let files = set.files();
    assert_eq!(
        files.len(),
        2,
        "expected V0001 and V0002 in push migration set"
    );
    assert_eq!(files[0].name(), "V0001__create_push_tables.sql");
    assert_eq!(files[1].name(), "V0002__partition_push_log.sql");
    for f in files {
        let go_path = go_dir.join(f.name());
        let go_bytes = fs::read(&go_path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", go_path.display()));
        assert_eq!(
            f.bytes(),
            go_bytes.as_slice(),
            "Rust copy of {} differs from Go copy at {}",
            f.name(),
            go_path.display()
        );
    }
}

#[tokio::test]
async fn partitioned_push_log_upgrade_retention_and_partition_drop() {
    let pool = common::fresh().await;
    let set = migration_set();
    let v1_set = MigrationSet::new(PUSH_MODULE_ID, [set.files()[0].clone()]);
    migrations::apply("main", &pool, &[partitions_migration_set(), v1_set])
        .await
        .unwrap();

    let day1: Timestamp = "2026-11-08T12:00:00Z".parse().unwrap();
    let old_append = "INSERT INTO fw_push_log (id, topic, type, client, data, logged_at) \
        SELECT coalesce(max(id), 0) + 1, 'fulfil:order:1', 'order.updated', 'acme', '{\"old\":true}', $1 \
        FROM fw_push_log";
    for _ in 0..5 {
        query(old_append)
            .bind(PgTimestamptz(day1))
            .execute(&pool)
            .await
            .unwrap();
    }

    // Upgrade to V0002.
    migrations::apply("main", &pool, &[set]).await.unwrap();

    let db = Db::from_pool("main", pool.clone(), true);
    let clock = Arc::new(ManualClock::starting_at(day1));
    let parts = PartitionManager::new(db.clone(), vec![log_table()], clock.clone()).unwrap();
    parts.run_pass(PassTrigger::Manual, None).await.unwrap();
    let pg = PostgresPushLog::with_partitions(db.clone(), Some(&parts)).unwrap();

    // last_id carries forward to 5; emptied table reports trimmed = 5.
    assert_eq!(pg.latest().await.unwrap(), 5);
    assert_eq!(pg.trimmed().await.unwrap(), 5);

    // CHECK (id > 5) rejects an old-relay insert computing id = 1.
    let err = query(old_append)
        .bind(PgTimestamptz(day1))
        .execute(&pool)
        .await
        .unwrap_err();
    let db_err = err.as_database_error().unwrap();
    assert_eq!(db_err.code().as_deref(), Some("23514"));
    assert_eq!(db_err.constraint(), Some("fw_push_log_id_after_migration"));

    // Cursor resume after upgrade: behind cursor gets reset(retention, 5); up-to-date gets empty.
    let topics = vec!["fulfil:order:1".to_owned()];
    assert_eq!(
        replay_for(&pg, &topics, "acme", Some("3")).await.unwrap(),
        ReplayOutcome::Reset {
            reason: "retention",
            latest: 5,
        }
    );
    assert_eq!(
        replay_for(&pg, &topics, "acme", Some("5")).await.unwrap(),
        ReplayOutcome::Events(Vec::new())
    );

    // Partitioned daily tables accept rows on day 1 and day 2.
    let e6 = PushLog::append(
        &pg,
        "fulfil:order:1".to_owned(),
        "order.updated".to_owned(),
        Some("acme".to_owned()),
        r#"{"v":6}"#.to_owned(),
        day1,
    )
    .await
    .unwrap();
    assert_eq!(e6.id, 6);

    let day1_later = day1 + SignedDuration::from_hours(1);
    let e7 = PushLog::append(
        &pg,
        "fulfil:order:1".to_owned(),
        "order.updated".to_owned(),
        Some("acme".to_owned()),
        r#"{"v":7}"#.to_owned(),
        day1_later,
    )
    .await
    .unwrap();
    assert_eq!(e7.id, 7);

    // Logical retention moves trimmed_id and hides id 6 without deleting any row.
    let pruned = PushLog::trim_before(&pg, day1 + SignedDuration::from_mins(30))
        .await
        .unwrap();
    assert_eq!(pruned, 6); // moved from 0 to 6
    assert_eq!(pg.trimmed().await.unwrap(), 6);
    let physical_rows: i64 = query_scalar("SELECT count(*) FROM fw_push_log")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(physical_rows, 2);
    let visible = PushLog::read_after(&pg, 0, &topics, "acme").await.unwrap();
    assert_eq!(visible.iter().map(|e| e.id).collect::<Vec<_>>(), vec![7]);

    // Advance 3 days and run partition retention pass -> day 1 partition dropped, last_id preserved.
    clock.advance(SignedDuration::from_hours(72));
    parts.run_pass(PassTrigger::Loop, None).await.unwrap();
    let remaining_rows: i64 = query_scalar("SELECT count(*) FROM fw_push_log")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(remaining_rows, 0);
    assert_eq!(pg.latest().await.unwrap(), 7);
    assert_eq!(pg.trimmed().await.unwrap(), 7);

    // New row after all partitions dropped continues at id 8.
    let e8 = PushLog::append(
        &pg,
        "fulfil:order:1".to_owned(),
        "order.updated".to_owned(),
        Some("acme".to_owned()),
        r#"{"v":8}"#.to_owned(),
        clock.now(),
    )
    .await
    .unwrap();
    assert_eq!(e8.id, 8);
}
