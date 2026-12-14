//! Strict JSON request decoding and JSON HTTP response helpers.

use axum::body::Body;
use http::header::{CONTENT_LENGTH, CONTENT_TYPE};
use http::{HeaderMap, Response, StatusCode};
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::csrf::is_json_media_type;
use crate::error::HttpError;

/// Decodes a JSON request body strictly:
/// - Checks `Content-Type` is `application/json` (or `application/*+json`), else `415`.
/// - Parses UTF-8 JSON without ever echoing offending input values in error messages (`400`).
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
    if body.is_empty() {
        return Err(HttpError::validation("request body is required"));
    }
    serde_json::from_slice::<T>(body).map_err(|err| {
        if err.is_syntax() || err.is_eof() {
            HttpError::validation("request body is not valid JSON")
        } else {
            HttpError::validation("request body does not match expected schema")
        }
    })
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
