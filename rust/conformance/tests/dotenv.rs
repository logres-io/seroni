//! `conformance/config/dotenv.json`: the `.env` file format (env-files contract section 4).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)] // helpers of a test crate, as tests (clippy.toml)

use seroni_conformance::json;
use seroni_core::config::parse_dotenv;

#[test]
fn the_format_matches_the_vector() {
    let doc = json("config/dotenv.json");
    let cases = doc["cases"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let (entries, failures) = parse_dotenv(case["text"].as_str().unwrap());
        if let Some(want) = case.get("errors") {
            let got: Vec<(u64, &str)> = failures
                .iter()
                .map(|f| (u64::try_from(f.line).unwrap(), f.kind.word()))
                .collect();
            let want: Vec<(u64, &str)> = want
                .as_array()
                .unwrap()
                .iter()
                .map(|e| (e["line"].as_u64().unwrap(), e["kind"].as_str().unwrap()))
                .collect();
            assert_eq!(got, want, "{name}");
            continue;
        }
        assert!(failures.is_empty(), "{name}: {failures:?}");
        let got: Vec<(&str, &str)> = entries
            .iter()
            .map(|e| (e.name.as_str(), e.value.as_str()))
            .collect();
        let want: Vec<(&str, &str)> = case["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| (e["name"].as_str().unwrap(), e["value"].as_str().unwrap()))
            .collect();
        assert_eq!(got, want, "{name}");
    }
}
