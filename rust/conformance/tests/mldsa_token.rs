//! `conformance/auth/mldsa-token.json`: platform tokens signed with RS256 or ML-DSA-65 (sessions
//! contract sections 5.2 and 5.5).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json as value};
use seroni_auth::{PlatformTokens, TokenResult};
use seroni_conformance::json;
use seroni_core::{Clock, FixedClock};

async fn verifier(doc: &Value, keys: Value) -> PlatformTokens {
    let clock: Arc<dyn Clock> = Arc::new(FixedClock::at(
        doc["now"].as_str().unwrap().parse().unwrap(),
    ));
    let issuer = doc["issuer"].as_str().unwrap();
    let tokens = PlatformTokens::new(issuer, Duration::from_secs(1), clock, false).unwrap();
    tokens
        .jwks()
        .load_static_jwks(&value!({ "keys": keys }))
        .await;
    tokens
}

async fn outcome(tokens: &PlatformTokens, token: &Value) -> String {
    match tokens.verify(token.as_str().unwrap()).await {
        TokenResult::Valid(_) => "valid".to_owned(),
        TokenResult::Invalid(reason) => reason.to_owned(),
        TokenResult::Unavailable(e) => panic!("the keys are loaded: {e}"),
    }
}

#[tokio::test]
async fn every_token_of_the_vector_has_its_outcome() {
    let doc = json("auth/mldsa-token.json");
    let tokens = verifier(&doc, doc["jwks"]["keys"].clone()).await;
    let mut wrong = Vec::new();
    for case in doc["cases"].as_array().unwrap() {
        let got = outcome(&tokens, &case["token"]).await;
        if got != case["expect"] {
            wrong.push(format!("{}: {got}, not {}", case["name"], case["expect"]));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// A key that section 5.2 does not keep is unknown to the token that names it.
#[tokio::test]
async fn a_key_the_contract_ignores_is_not_kept() {
    let doc = json("auth/mldsa-token.json");
    let key = |kid: &str| {
        let keys = doc["jwks"]["keys"].as_array().unwrap();
        keys.iter().find(|k| k["kid"] == kid).unwrap().clone()
    };
    let token = |name: &str| {
        let cases = doc["cases"].as_array().unwrap();
        cases.iter().find(|c| c["name"] == name).unwrap()["token"].clone()
    };
    let (rsa, mldsa) = (key("vec-rsa-1"), key("vec-mldsa-1"));
    let short = mldsa["pub"].as_str().unwrap()[4..].to_owned();
    for (key, member, to, name) in [
        (&mldsa, "alg", Value::Null, "valid_ml_dsa_65"),
        (&mldsa, "alg", value!("ML-DSA-87"), "valid_ml_dsa_65"),
        (&mldsa, "use", value!("enc"), "valid_ml_dsa_65"),
        (&mldsa, "priv", value!("AAAA"), "valid_ml_dsa_65"),
        (&mldsa, "pub", value!(short), "valid_ml_dsa_65"),
        (&rsa, "alg", value!("RS512"), "valid_rs256"),
        (&rsa, "use", value!("enc"), "valid_rs256"),
    ] {
        let as_published = verifier(&doc, value!([key])).await;
        assert_eq!(outcome(&as_published, &token(name)).await, "valid");
        let mut changed = key.clone();
        if to.is_null() {
            changed.as_object_mut().unwrap().remove(member);
        } else {
            changed[member] = to.clone();
        }
        let tokens = verifier(&doc, value!([changed])).await;
        let got = outcome(&tokens, &token(name)).await;
        assert_eq!(got, "unknown_kid", "{member} {to}");
    }
}
