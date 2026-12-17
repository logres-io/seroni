//! Strict JSON request decoding and JSON HTTP response helpers.

use axum::body::Body;
use http::header::{CONTENT_LENGTH, CONTENT_TYPE};
use http::{HeaderMap, Response, StatusCode};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::csrf::is_json_media_type;
use crate::error::HttpError;

/// Decodes a JSON request body the contract's way (http contract section 7, openapi contract
/// section 2):
/// - `Content-Type` is matched by media type, ignoring letter case and parameters
///   (`application/json; charset=utf-8` is accepted); anything else is `415`.
/// - The document is an object. A `null` document is read as an object with no members; any
///   other root value is a failure at `body`.
/// - A `null` member is read as an absent member, so a defaulted or optional member takes its
///   default and the validation rules answer, not the decoder.
/// - A failure is `400 VALIDATION` with one `INVALID_JSON` detail whose key is the path of the
///   member being read (`name`, `address.city`, `items.0.sku`; a member the type does not know
///   is named by its own path), or `body` when the failure is not inside a member (text that is
///   not JSON, no body at all, a root that is not an object). The offending value is never echoed.
pub fn decode_json<T: DeserializeOwned>(headers: &HeaderMap, body: &[u8]) -> Result<T, HttpError> {
    let ct = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !is_json_media_type(ct) {
        return Err(HttpError::unsupported_media_type(
            "content type must be application/json",
        ));
    }
    let invalid = |key: &str, why: &str| {
        HttpError::validation("request is invalid")
            .with_details(vec![(key.to_owned(), format!("INVALID_JSON: {why}"))])
    };
    let first = body.iter().find(|b| !b.is_ascii_whitespace()).copied();
    let Some(first) = first else {
        return Err(invalid("body", "unexpected end of input"));
    };
    // A `null` document reads as an object with no members.
    if is_null_document(body) {
        return decode_value(&Value::Object(Map::new()), &invalid);
    }
    if first != b'{' {
        // Text that is not JSON, or JSON that is not an object.
        return Err(match serde_json::from_slice::<Value>(body) {
            Ok(_) => invalid("body", "must be a JSON object"),
            Err(_) => invalid("body", "malformed JSON"),
        });
    }
    let mut de = serde_json::Deserializer::from_slice(body);
    match serde_path_to_error::deserialize::<_, T>(&mut de) {
        Ok(value) => de
            .end()
            .map(|()| value)
            .map_err(|_| invalid("body", "malformed JSON")),
        Err(err) => {
            let inner = err.inner();
            if inner.is_syntax() || inner.is_eof() {
                let why = if inner.is_eof() {
                    "unexpected end of input"
                } else {
                    "malformed JSON"
                };
                return Err(invalid(&path_key(&err), why));
            }
            // A data error: a `null` member reads as absent, so retry without them.
            if let Ok(mut doc) = serde_json::from_slice::<Value>(body) {
                strip_nulls(&mut doc);
                return decode_value(&doc, &invalid);
            }
            Err(invalid(&path_key(&err), "wrong type or format"))
        }
    }
}

fn is_null_document(body: &[u8]) -> bool {
    body.trim_ascii() == b"null"
}

fn decode_value<T: DeserializeOwned>(
    doc: &Value,
    invalid: &dyn Fn(&str, &str) -> HttpError,
) -> Result<T, HttpError> {
    serde_path_to_error::deserialize::<_, T>(doc)
        .map_err(|err| invalid(&path_key(&err), "wrong type or format"))
}

/// The detail key of a failure: the member path, or `body` when it is not inside a member.
fn path_key(err: &serde_path_to_error::Error<serde_json::Error>) -> String {
    let path = err.path().to_string();
    if path.is_empty() || path == "." {
        "body".to_owned()
    } else {
        path
    }
}

/// Removes every `null` object member, at any depth.
fn strip_nulls(v: &mut Value) {
    match v {
        Value::Object(map) => {
            map.retain(|_, m| !m.is_null());
            map.values_mut().for_each(strip_nulls);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_nulls),
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

/// Builds a JSON HTTP response with `Content-Type: application/json` and exact `Content-Length`.
pub fn json_response<T: Serialize>(
    status: StatusCode,
    value: &T,
) -> Result<Response<Body>, HttpError> {
    let bytes = serde_json::to_vec(value).map_err(|_| HttpError::internal())?;
    bytes_response(status, "application/json", bytes)
}

/// Builds a `204 No Content` response.
pub fn no_content_response() -> Response<Body> {
    Response::builder()
        .status(StatusCode::NO_CONTENT)
        .body(Body::empty())
        .unwrap_or_else(|_| Response::new(Body::empty()))
}

/// Builds a response from raw bytes with explicit `Content-Type` and `Content-Length`.
pub fn bytes_response(
    status: StatusCode,
    content_type: &str,
    body: Vec<u8>,
) -> Result<Response<Body>, HttpError> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, content_type)
        .header(CONTENT_LENGTH, body.len().to_string())
        .body(Body::from(body))
        .map_err(|_| HttpError::internal())
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::HeaderValue;
    use serde::Deserialize;

    #[derive(Debug, Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Thing {
        #[serde(default)]
        name: String,
        #[serde(default)]
        count: i32,
    }

    fn headers(ct: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(CONTENT_TYPE, HeaderValue::from_str(ct).unwrap());
        h
    }

    fn key_of(body: &str) -> String {
        let err = decode_json::<Thing>(&headers("application/json"), body.as_bytes()).unwrap_err();
        let details = err.ordered_details();
        assert_eq!(details.len(), 1, "{details:?}");
        assert!(details[0].1.starts_with("INVALID_JSON: "));
        details[0].0.clone()
    }

    #[test]
    fn a_failure_names_the_member_path() {
        assert_eq!(key_of(r#"{"name":"#), "name");
        assert_eq!(key_of(r#"{"count":"x"}"#), "count");
        assert_eq!(key_of(r#"{"name":1}"#), "name");
        assert_eq!(key_of(r#"{"extra":1}"#), "extra");
    }

    #[test]
    fn a_failure_outside_a_member_is_at_body() {
        assert_eq!(key_of("not json"), "body");
        assert_eq!(key_of(""), "body");
        assert_eq!(key_of("[1,2]"), "body");
        assert_eq!(key_of("7"), "body");
    }

    #[test]
    fn null_is_an_empty_object_and_a_null_member_is_absent() {
        let h = headers("application/json");
        let t: Thing = decode_json(&h, b"null").unwrap();
        assert_eq!((t.name.as_str(), t.count), ("", 0));
        let t: Thing = decode_json(&h, br#"{"name":null,"count":3}"#).unwrap();
        assert_eq!((t.name.as_str(), t.count), ("", 3));
    }

    #[test]
    fn the_content_type_is_a_media_type() {
        for ct in ["application/json; charset=utf-8", "Application/JSON"] {
            assert!(decode_json::<Thing>(&headers(ct), b"{}").is_ok(), "{ct}");
        }
        assert!(decode_json::<Thing>(&headers("text/plain"), b"{}").is_err());
    }

    #[test]
    fn the_value_is_not_echoed() {
        let err = decode_json::<Thing>(&headers("application/json"), br#"{"count":"hunter2"}"#)
            .unwrap_err();
        assert!(!format!("{:?}", err.ordered_details()).contains("hunter2"));
    }
}
