//! Shared conformance vectors for `seroni-push` (`conformance/push/*.json`): the vectors a service
//! runs under push contract section 18 (`topics.json`, the JWKS case of `tickets.json`, and
//! `mint.json`). `wire.json`, `replay.json`, `spelling.json`, `issued-before.json` and the
//! verification cases of `tickets.json` are the gateway's, run by Go.
#![expect(clippy::unwrap_used, reason = "conformance test harness")]

use std::sync::{Arc, Mutex};

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use jiff::Timestamp;
use serde_json::Value;
use seroni_conformance::json;
use seroni_core::config::Environment;
use seroni_core::{
    AppBuilder, AppName, Boot, ClientId, Context, FixedClock, Permission, PrincipalId,
};
use seroni_db::{Databases, Db};
use seroni_push::{PushModule, Pushes, TicketError, TicketKeys, TicketOptions, TopicRule};
use seroni_usecase::push::{check_raw_data, check_topic, check_type};
use sqlx::postgres::PgPoolOptions;

fn as_str_list(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|arr| arr.iter().map(|x| x.as_str().unwrap().to_owned()).collect())
        .unwrap_or_default()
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
        let res = check_topic(&text);
        let want_accepted = c["accepted"].as_bool().unwrap();
        assert_eq!(
            res.is_ok(),
            want_accepted,
            "topic {text:?}: res={res:?}, want accepted={want_accepted}"
        );
        if !want_accepted {
            assert_eq!(
                res.unwrap_err().reason,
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
        let res = check_type(&text);
        let want_accepted = c["accepted"].as_bool().unwrap();
        assert_eq!(
            res.is_ok(),
            want_accepted,
            "type {text:?}: res={res:?}, want accepted={want_accepted}"
        );
        if !want_accepted {
            assert_eq!(
                res.unwrap_err().reason,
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
        let res = check_raw_data(&raw, max_bytes);
        if let Some(want_code) = c.get("code").and_then(Value::as_str) {
            let err = res.expect_err(&format!("data {raw} expected error {want_code}"));
            assert_eq!(err.reason, want_code, "data {raw}");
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
}

/// The `rules` cases of `topics.json` (push contract section 6.3), against `TopicRule::allows`:
/// the evaluation the UI module's ticket route applies (server-rendered UI contract section 21
/// rule 4).
#[test]
fn topics_vector_rules() {
    let v = json("push/topics.json");
    let cases = v["rules"].as_array().unwrap();
    assert!(!cases.is_empty());
    for (i, c) in cases.iter().enumerate() {
        let rule = declare_rule(&c["rule"]).unwrap();
        let cx = if c["context"].is_null() {
            None
        } else {
            let k = &c["context"];
            let mut cx = Context::new(ClientId::new(k["client"].as_str().unwrap()).unwrap());
            if let Some(p) = k["principal"].as_str() {
                cx = cx.with_principal(PrincipalId::new(p).unwrap());
            }
            let perms = as_str_list(&k["permissions"])
                .iter()
                .map(|p| Permission::try_from(p.as_str()).unwrap())
                .collect::<Vec<_>>();
            Some(cx.with_permissions(perms))
        };
        let topic = c["topic"].as_str().unwrap();
        assert_eq!(
            rule.allows(cx.as_ref(), topic),
            c["allowed"].as_bool().unwrap(),
            "rules[{i}]: {} for {topic}",
            c["rule"]
        );
    }
}

#[test]
fn tickets_vector_jwks() {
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
}

/// Builds the module of `application` on a pool that never connects (minting touches no database),
/// with `push.ticket.key` set and the clock stopped at `now`.
async fn pushes_at(application: &str, ticket_key: &str, now: Timestamp) -> Pushes {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppBuilder::new(AppName::of("push-conformance"))
        .config_dir(dir.path().join("none"))
        .clock(Arc::new(FixedClock::at(now)))
        .environment(Environment::from_pairs([
            ("APP_ENV", "test"),
            ("PUSH_TICKET_KEY", ticket_key),
        ]));
    let declared = app.module(PushModule::new(application));
    let slot = Arc::new(Mutex::new(None));
    let out = Arc::clone(&slot);
    let _built = app
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            let pool = PgPoolOptions::new()
                .connect_lazy("postgres://unused@127.0.0.1:1/unused")
                .unwrap();
            let databases = Databases::of(Db::from_pool("main", pool, false));
            *out.lock().unwrap() = Some(declared.build(boot, &databases)?);
            Ok(())
        })
        .await
        .unwrap();
    slot.lock().unwrap().take().unwrap()
}

fn b64(text: &str) -> String {
    URL_SAFE_NO_PAD.encode(text.as_bytes())
}

#[tokio::test]
async fn mint_vector() {
    let v = json("push/mint.json");
    let key = &v["keys"]["current"];
    let ticket_key = format!(
        "{}:{}",
        key["kid"].as_str().unwrap(),
        key["seed"].as_str().unwrap()
    );
    let now = Timestamp::from_second(v["now"].as_i64().unwrap()).unwrap();
    let pushes = pushes_at(v["application"].as_str().unwrap(), &ticket_key, now).await;
    assert_eq!(
        pushes.jwks()["keys"][0]["x"],
        key["x"],
        "the public key of the seed"
    );

    for c in v["cases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let mut cx = Context::new(ClientId::new(c["client"].as_str().unwrap()).unwrap());
        if let Some(p) = c["principal"].as_str() {
            cx = cx.with_principal(PrincipalId::new(p).unwrap());
        }
        let topics: Vec<String> = if let Some(generate) = c["topics"].get("generate") {
            assert!(generate.is_string(), "{name}");
            (0..=100).map(|i| format!("fulfil:order:o{i}")).collect()
        } else {
            as_str_list(&c["topics"])
        };
        let refs: Vec<&str> = topics.iter().map(String::as_str).collect();
        let options = TicketOptions {
            proof_key: c["proofKey"].as_str().map(str::to_owned),
            stream_expiry: c["streamExpiry"]
                .as_i64()
                .map(|s| Timestamp::from_second(s).unwrap()),
        };
        let got = pushes.ticket_with(&cx, &options, &refs);
        let expect = &c["expect"];
        if expect["refused"].as_bool() == Some(true) {
            assert!(
                matches!(got, Err(TicketError::Refused(_))),
                "{name}: expected a refusal, got {got:?}"
            );
            continue;
        }
        let token = got.unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(token, expect["token"].as_str().unwrap(), "{name}");
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(
            parts[0],
            b64(expect["header"].as_str().unwrap()),
            "{name}: header"
        );
        assert_eq!(
            parts[1],
            b64(expect["payload"].as_str().unwrap()),
            "{name}: payload"
        );
    }
}
