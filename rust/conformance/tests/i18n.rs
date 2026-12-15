//! Shared conformance vectors for `seroni-i18n` (`conformance/i18n/cases.json`) and embedded UI-kit
//! message catalogs (`ui-kit/messages/*.json`).
#![expect(clippy::unwrap_used, reason = "conformance test harness")]

use std::fs;
use std::path::Path;

use serde_json::Value;
use seroni_conformance::json;
use seroni_i18n::{
    Args, Bundle, Layer, LocaleConfig, LocaleResolver, format_message, kit, kit_catalogs,
    parse_catalog, placeholders, plural_category,
};

fn args_from_json(v: &Value) -> Args {
    let mut map = Args::new();
    if let Some(obj) = v.as_object() {
        for (k, val) in obj {
            let text = match val {
                Value::Null => String::new(),
                Value::String(s) => s.clone(),
                Value::Number(n) => n.to_string(),
                Value::Bool(b) => b.to_string(),
                Value::Array(_) | Value::Object(_) => val.to_string(),
            };
            map.insert(k.clone(), text);
        }
    }
    map
}

fn bundle_from_vector(v: &Value) -> Bundle {
    let mut layers = Vec::new();
    for raw_layer in v["layers"].as_array().unwrap() {
        let mut layer = Layer::new();
        for (tag, raw_cat) in raw_layer.as_object().unwrap() {
            let bytes = serde_json::to_vec(raw_cat).unwrap();
            let cat = parse_catalog(&bytes).unwrap();
            layer.insert(tag.clone(), cat);
        }
        layers.push(layer);
    }
    Bundle::new(layers)
}

#[test]
fn i18n_lookup_format_placeholders_plurals_resolve_validation() {
    let v = json("i18n/cases.json");
    let bundle = bundle_from_vector(&v);

    let lookup = v["lookup"].as_array().unwrap();
    assert!(!lookup.is_empty());
    for c in lookup {
        let locale = c["locale"].as_str().unwrap();
        let key = c["key"].as_str().unwrap();
        let a = args_from_json(&c["args"]);
        let want = c["expect"].as_str().unwrap();
        assert_eq!(
            bundle.message(locale, key, &a),
            want,
            "lookup({locale:?}, {key:?}, {a:?})"
        );
    }

    let format_cases = v["format"].as_array().unwrap();
    assert!(!format_cases.is_empty());
    for c in format_cases {
        let text = c["text"].as_str().unwrap();
        let a = args_from_json(&c["args"]);
        let want = c["expect"].as_str().unwrap();
        assert_eq!(format_message(text, &a), want, "format({text:?})");
    }

    for c in v["placeholders"].as_array().unwrap() {
        let text = c["text"].as_str().unwrap();
        let want: Vec<String> = c["expect"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_owned())
            .collect();
        assert_eq!(placeholders(text), want, "placeholders({text:?})");
    }

    let plurals = v["plurals"].as_array().unwrap();
    assert!(!plurals.is_empty());
    for c in plurals {
        let lang = c["lang"].as_str().unwrap();
        let count = c["count"].as_str().unwrap();
        let want = c["expect"].as_str().unwrap();
        assert_eq!(
            plural_category(lang, count),
            want,
            "plural({lang:?}, {count:?})"
        );
    }

    let resolve_cases = v["resolve"].as_array().unwrap();
    assert!(!resolve_cases.is_empty());
    for c in resolve_cases {
        let supported: Vec<String> = c["supported"]
            .as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_str().unwrap().to_owned())
            .collect();
        let resolver = LocaleResolver::new(LocaleConfig {
            supported,
            bundle: None,
        });
        let got = resolver.resolve(
            c["user"].as_str(),
            c["tenant"].as_str(),
            c["acceptLanguage"].as_str(),
        );
        let want = c["expect"].as_str().unwrap();
        assert_eq!(got, want, "resolve({c})");
    }

    let val_cases = v["validation"].as_array().unwrap();
    assert!(!val_cases.is_empty());
    for c in val_cases {
        let locale = c["locale"].as_str().unwrap();
        let code = c["code"].as_str().unwrap();
        let params = args_from_json(&c["params"]);
        let message = c["message"].as_str().unwrap();
        let want = c["expect"].as_str().unwrap();
        assert_eq!(
            bundle.validation(locale, code, &params, message),
            want,
            "validation({locale:?}, {code:?})"
        );
    }
}

#[test]
fn embedded_kit_catalogs_match_ui_kit_messages() {
    let embedded = kit_catalogs();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ui-kit/messages");
    for tag in ["en", "af"] {
        let disk_bytes = fs::read(dir.join(format!("{tag}.json"))).unwrap();
        let disk_cat = parse_catalog(&disk_bytes).unwrap();
        assert_eq!(embedded.get(tag), Some(&disk_cat), "kit catalog {tag}");
    }
    assert!(kit().has("en", "kit.dialog.close"));
    assert!(kit().has("af", "kit.dialog.close"));
}
