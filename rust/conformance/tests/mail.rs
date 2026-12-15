//! Runs 100% of the outbound mail conformance vectors in `conformance/mail/messages.json`
//! (mail contract sections 3 and 5): every message refusal reason and every exact batch item JSON
//! payload (member order, optional omission, UTC `Instant.toString()`, and Jackson upper-case hex
//! control-character escapes).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use serde_json::{Map, Value};
use seroni_conformance::json;
use seroni_core::config::Environment;
use seroni_core::{AppBuilder, AppName, ClientId, Context, CorrelationId, parse_instant};
use seroni_mail::{Address, Mail, MailModule, MailType, item};

/// Expands every `{"repeat": s, "times": n}` object into `s.repeat(n)`, preserving the exact
/// member insertion order of every other JSON object (`serde_json`'s `preserve_order` feature).
fn expand(v: &Value) -> Value {
    match v {
        Value::Object(map) => {
            if map.len() == 2
                && let (Some(Value::String(text)), Some(Value::Number(times))) =
                    (map.get("repeat"), map.get("times"))
                && let Some(n) = times.as_u64()
            {
                let count = usize::try_from(n).unwrap();
                return Value::String(text.repeat(count));
            }
            let mut out = Map::with_capacity(map.len());
            for (k, val) in map {
                out.insert(k.clone(), expand(val));
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(expand).collect()),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => v.clone(),
    }
}

/// Rewrites `\uXXXX` escapes in a JSON string to upper-case hex (matching Jackson's JSON writer).
fn upper_hex_escapes(json_str: String) -> String {
    let mut bytes = json_str.into_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' || i + 1 >= bytes.len() {
            i += 1;
            continue;
        }
        if bytes[i + 1] == b'u' && i + 5 < bytes.len() {
            for b in &mut bytes[i + 2..i + 6] {
                if *b >= b'a' && *b <= b'f' {
                    *b -= b'a' - b'A';
                }
            }
            i += 6;
            continue;
        }
        i += 2;
    }
    String::from_utf8(bytes).unwrap()
}

fn parse_addresses(val: &Value) -> Vec<Address> {
    val.as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            let obj = entry.as_object().unwrap();
            let addr = obj["address"].as_str().unwrap();
            match obj.get("name").and_then(Value::as_str) {
                Some(name) => Address::named(addr, name),
                None => Address::new(addr),
            }
        })
        .collect()
}

fn build_vector_mail(
    declared_type: &MailType,
    undeclared_type: &MailType,
    raw_msg: &Value,
) -> Result<Mail, seroni_mail::InvalidMessageError> {
    let expanded = expand(raw_msg);
    let obj = expanded.as_object().unwrap();

    for key in obj.keys() {
        assert!(
            matches!(
                key.as_str(),
                "declared"
                    | "to"
                    | "cc"
                    | "bcc"
                    | "sender"
                    | "replyTo"
                    | "subject"
                    | "text"
                    | "html"
                    | "reference"
                    | "idempotencyKey"
                    | "expiresAt"
            ),
            "unexpected vector message field: {key}"
        );
    }

    let is_declared = obj.get("declared").and_then(Value::as_bool).unwrap_or(true);
    let mail_type = if is_declared {
        declared_type.clone()
    } else {
        undeclared_type.clone()
    };

    let mut builder = Mail::builder(mail_type);

    if let Some(to) = obj.get("to") {
        builder = builder.to_all(parse_addresses(to));
    }
    if let Some(cc) = obj.get("cc") {
        builder = builder.cc_all(parse_addresses(cc));
    }
    if let Some(bcc) = obj.get("bcc") {
        builder = builder.bcc_all(parse_addresses(bcc));
    }
    if let Some(sender) = obj.get("sender") {
        builder = builder.sender(sender.as_str().unwrap());
    }
    if let Some(reply_to) = obj.get("replyTo") {
        builder = builder.reply_to(reply_to.as_str().unwrap());
    }
    if let Some(subject) = obj.get("subject") {
        builder = builder.subject(subject.as_str().unwrap());
    }
    if let Some(text) = obj.get("text") {
        builder = builder.text(text.as_str().unwrap());
    }
    if let Some(html) = obj.get("html") {
        builder = builder.html(html.as_str().unwrap());
    }
    if let Some(reference) = obj.get("reference") {
        builder = builder.reference(reference.as_str().unwrap());
    }
    if let Some(key) = obj.get("idempotencyKey") {
        builder = builder.idempotency_key(key.as_str().unwrap());
    }
    if let Some(expires_at) = obj.get("expiresAt") {
        if expires_at.is_null() {
            builder = builder.expires_at_opt(None);
        } else {
            let ts = parse_instant(expires_at.as_str().unwrap()).unwrap();
            builder = builder.expires_at(ts);
        }
    }

    builder.build()
}

fn clip(s: &str) -> String {
    if s.len() > 600 {
        format!("{}...", &s[..600])
    } else {
        s.to_owned()
    }
}

#[test]
fn mail_message_conformance_vectors() {
    let declared_type = MailType::new("test:billing:invoice:issued", "Invoice issued", "");
    let undeclared_type = MailType::new("test:billing:invoice:issued", "Invoice issued", "");

    // Declare `declared_type` via `MailModule` (leaving `undeclared_type` undeclared).
    let mut app = AppBuilder::new(AppName::of("test"))
        .environment(Environment::from_pairs([("APP_ENV", "test")]));
    let _decl = app.module(MailModule::new([declared_type.clone()]));

    let doc = json("mail/messages.json");
    assert!(!doc["description"].as_str().unwrap().is_empty());
    assert!(!doc["howToRun"].as_str().unwrap().is_empty());

    let cases = doc["cases"].as_array().unwrap();
    assert!(!cases.is_empty(), "vector file has no cases");

    let mut item_count = 0usize;
    let mut refusal_count = 0usize;

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let expect = case["expect"].as_object().unwrap();
        let res = build_vector_mail(&declared_type, &undeclared_type, &case["message"]);

        if let Some(want_reason) = expect.get("refused").and_then(Value::as_str) {
            refusal_count += 1;
            let err = res.expect_err(&format!(
                "{name}: expected refusal {want_reason}, but message built successfully"
            ));
            assert_eq!(
                err.reason().as_str(),
                want_reason,
                "{name}: got reason {} ({err}), want {want_reason}",
                err.reason()
            );
        } else {
            item_count += 1;
            let mail = res.unwrap_or_else(|e| panic!("{name}: unexpectedly refused: {e}"));
            let ctx_obj = case["context"].as_object().unwrap();
            let ctx = Context::new(ClientId::new(ctx_obj["client"].as_str().unwrap()).unwrap())
                .with_correlation(
                    CorrelationId::new(ctx_obj["correlation"].as_str().unwrap()).unwrap(),
                );
            let id = case["id"].as_str().unwrap();

            let expanded_expect = expand(&expect["item"]);
            let want = upper_hex_escapes(serde_json::to_string(&expanded_expect).unwrap());
            let got = item(&ctx, id, &mail);
            assert_eq!(
                got,
                want,
                "{name}: batch item mismatch\n got {}\nwant {}",
                clip(&got),
                clip(&want)
            );
        }
    }

    assert!(
        item_count >= 5 && refusal_count >= 40,
        "read {item_count} items and {refusal_count} refusals; vector file may be truncated"
    );
}
