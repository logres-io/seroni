//! Secrets `env` driver conformance suite: `conformance/secrets/env.json` (sections `prefixes`,
//! `variables` and `finds`), run against the real `seroni-secrets` env store.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::HashMap;
use std::mem;
use std::sync::{Arc, Mutex};

use serde_json::Value;
use seroni_conformance::json;
use seroni_core::{AppBuilder, AppName, Boot, ClientId};
use seroni_secrets::{
    EnvStoreFactory, SecretResult, SecretStore, SecretStoreError, SecretStoreFactory,
};

type Store = Result<Arc<dyn SecretStore>, String>;

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("case lacks string '{k}': {v}"))
}

fn section<'a>(root: &'a Value, name: &str) -> &'a Vec<Value> {
    let cases = root
        .get(name)
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("vector lacks section '{name}'"));
    assert!(!cases.is_empty(), "section '{name}' is empty");
    cases
}

fn env_map(v: &Value) -> HashMap<String, String> {
    v.as_object()
        .expect("environment is an object")
        .iter()
        .map(|(k, v)| (k.clone(), v.as_str().expect("string value").to_owned()))
        .collect()
}

/// Builds env stores (each `(prefix, environment)`) through the factory, as an application does.
async fn build_stores(specs: Vec<(String, HashMap<String, String>)>) -> Vec<Store> {
    let out: Arc<Mutex<Vec<Store>>> = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&out);
    AppBuilder::new(AppName::of("conformance"))
        .configure()
        .await
        .unwrap()
        .build(async move |boot: &mut Boot| {
            for (prefix, env) in specs {
                let store = EnvStoreFactory::new(prefix)
                    .with_map(env)
                    .create("env", boot);
                sink.lock().unwrap().push(store);
            }
            Ok(())
        })
        .await
        .unwrap();
    mem::take(&mut *out.lock().unwrap())
}

#[derive(Debug, PartialEq)]
enum Outcome {
    Found(String),
    NotFound,
    Refused,
    InvalidName,
}

async fn ask(store: &Arc<dyn SecretStore>, client: &str, secret: &str) -> Outcome {
    let Ok(client) = ClientId::try_from(client) else {
        // The client type cannot hold the value: that is a refusal by construction.
        return Outcome::Refused;
    };
    match store.find(&client, secret).await {
        Ok(SecretResult::Found(v)) => Outcome::Found(v.expose().to_owned()),
        Ok(SecretResult::NotFound) => Outcome::NotFound,
        Ok(SecretResult::Refused { .. }) => Outcome::Refused,
        Err(SecretStoreError::InvalidName(_)) => Outcome::InvalidName,
        Err(e) => panic!("unexpected store error: {e}"),
    }
}

fn expected(expect: &Value) -> Outcome {
    let o = expect.as_object().expect("expect is an object");
    assert_eq!(o.len(), 1, "unknown expect shape: {expect}");
    if let Some(v) = o.get("found") {
        return Outcome::Found(v.as_str().expect("found is a string").to_owned());
    }
    if o.get("notFound") == Some(&Value::Bool(true)) {
        return Outcome::NotFound;
    }
    if o.get("refused") == Some(&Value::Bool(true)) {
        return Outcome::Refused;
    }
    if o.get("invalidName") == Some(&Value::Bool(true)) {
        return Outcome::InvalidName;
    }
    panic!("unknown expect shape: {expect}");
}

/// The variable a lossy encoding would read for (client, secret).
fn lossy_variable(prefix: &str, client: &str, secret: &str) -> String {
    let c: String = client
        .to_ascii_uppercase()
        .chars()
        .map(|c| if c == '-' { '_' } else { c })
        .collect();
    format!(
        "{prefix}{c}__{}",
        secret.to_ascii_uppercase().replace('-', "_")
    )
}

#[tokio::test]
async fn env_secret_store_vector() {
    let root = json("secrets/env.json");

    // prefixes
    let prefixes = section(&root, "prefixes");
    let specs = prefixes
        .iter()
        .map(|c| (s(c, "prefix").to_owned(), HashMap::new()))
        .collect();
    let stores = build_stores(specs).await;
    for (case, store) in prefixes.iter().zip(&stores) {
        let valid = case["expect"]
            .get("valid")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| panic!("unknown expect shape: {}", case["expect"]));
        assert_eq!(store.is_ok(), valid, "prefixes: {}", s(case, "name"));
    }

    // variables
    let variables = section(&root, "variables");
    let specs = variables
        .iter()
        .map(|c| {
            let prefix = s(c, "prefix");
            let expect = &c["expect"];
            let env = match expect.get("variable").and_then(Value::as_str) {
                Some(v) => HashMap::from([(v.to_owned(), "x".to_owned())]),
                None => HashMap::from([(
                    lossy_variable(prefix, s(c, "client"), s(c, "secret")),
                    "x".to_owned(),
                )]),
            };
            (prefix.to_owned(), env)
        })
        .collect();
    let stores = build_stores(specs).await;
    for (case, store) in variables.iter().zip(&stores) {
        let store = store.as_ref().unwrap_or_else(|e| panic!("{e}"));
        let name = s(case, "name");
        let want = if case["expect"].get("variable").is_some() {
            Outcome::Found("x".to_owned())
        } else {
            expected(&case["expect"])
        };
        assert_eq!(
            ask(store, s(case, "client"), s(case, "secret")).await,
            want,
            "variables: {name}"
        );
    }

    // finds
    let finds = section(&root, "finds");
    let specs = finds
        .iter()
        .map(|c| (s(c, "prefix").to_owned(), env_map(&c["environment"])))
        .collect();
    let stores = build_stores(specs).await;
    for (case, store) in finds.iter().zip(&stores) {
        let store = store.as_ref().unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(
            ask(store, s(case, "client"), s(case, "secret")).await,
            expected(&case["expect"]),
            "finds: {}",
            s(case, "name")
        );
    }
    println!(
        "secrets/env.json: ran {} cases",
        prefixes.len() + variables.len() + finds.len()
    );
}
