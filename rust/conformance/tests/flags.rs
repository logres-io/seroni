//! `conformance/flags/evaluation.json`: feature flag validation and 4-step deterministic evaluation.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::Value;
use seroni_conformance::json;
use seroni_flags::{
    EvalContext, FlagDefinition, FlagState, Flags, Lifecycle, Snapshot, evaluate_state,
    is_valid_enum_value, is_valid_key,
};

fn parse_def(v: &Value) -> FlagDefinition {
    let key = v["key"].as_str().unwrap();
    let expose = v
        .get("exposeToClient")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let def = match v["valueType"].as_str().unwrap() {
        "BOOL" => FlagDefinition::bool_flag(
            key,
            v["defaultValue"].as_bool().unwrap(),
            "conformance flag",
            Lifecycle::Release,
        )
        .unwrap(),
        "ENUM" => {
            let allowed: Vec<String> = v["allowedValues"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s.as_str().unwrap().to_owned())
                .collect();
            FlagDefinition::enum_flag(
                key,
                allowed,
                v["defaultValue"].as_str().unwrap(),
                "conformance flag",
                Lifecycle::Release,
            )
            .unwrap()
        }
        other => panic!("unknown valueType {other}"),
    };
    def.expose_to_client(expose)
}

#[test]
fn flags_evaluation_vectors() {
    let doc = json("flags/evaluation.json");

    for c in doc["keyCases"].as_array().unwrap() {
        assert_eq!(
            is_valid_key(c["key"].as_str().unwrap()),
            c["valid"].as_bool().unwrap(),
            "keyCase {c}"
        );
    }
    for c in doc["enumValueCases"].as_array().unwrap() {
        assert_eq!(
            is_valid_enum_value(c["value"].as_str().unwrap()),
            c["valid"].as_bool().unwrap(),
            "enumValueCase {c}"
        );
    }
    for c in doc["evalCases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let def = parse_def(&c["flag"]);
        let state: Option<FlagState> = if c["state"].is_null() {
            None
        } else {
            Some(serde_json::from_value(c["state"].clone()).unwrap())
        };
        let ctx: EvalContext = serde_json::from_value(c["evalCtx"].clone()).unwrap();
        let res = evaluate_state(&def, state.as_ref(), &ctx);
        let exp = &c["expect"];
        assert_eq!(res.value.to_json(), exp["value"], "{name}: value");
        assert_eq!(
            res.reason.as_str(),
            exp["reason"].as_str().unwrap(),
            "{name}: reason"
        );
        assert_eq!(
            res.rule_id,
            exp["ruleId"].as_str().unwrap(),
            "{name}: ruleId"
        );
    }
    for c in doc["exposedCases"].as_array().unwrap() {
        let name = c["name"].as_str().unwrap();
        let defs: Vec<FlagDefinition> = c["flags"]
            .as_array()
            .unwrap()
            .iter()
            .map(parse_def)
            .collect();
        let snap: Snapshot = serde_json::from_value(c["snapshot"].clone()).unwrap();
        let ctx: EvalContext = serde_json::from_value(c["evalCtx"].clone()).unwrap();
        let flags = Flags::new(defs).unwrap();
        flags.apply_snapshot(snap);
        let got = flags.evaluate_client_exposed(&ctx);
        let exp = c["expect"].as_object().unwrap();
        assert_eq!(got.len(), exp.len(), "{name}: exposed count");
        for (k, v) in exp {
            assert_eq!(got.get(k), Some(v), "{name}: key {k}");
        }
    }
}
