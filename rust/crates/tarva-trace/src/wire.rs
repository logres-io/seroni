//! W3C Trace Context Level 1 wire format (`traceparent`, `tracestate`), HTTP header
//! injection/extraction, and outbox `headers` JSONB helpers (`docs/contracts/tracing.md` §2–§5).

use std::collections::BTreeMap;

use http::HeaderMap;
use http::header::{HeaderName, HeaderValue};
use jiff::{SignedDuration, Timestamp};
use serde_json::{Map, Value};

use crate::ids::{SpanId, TraceFlags, TraceId, decode_lower_hex};

/// Standard W3C `traceparent` header name.
pub const HEADER_TRACEPARENT: &str = "traceparent";
/// Standard W3C `tracestate` header name.
pub const HEADER_TRACESTATE: &str = "tracestate";
/// Caller-requested capture header (`X-Trace-Keep: 1`, requires `{app}:admin:tracing:capture`).
pub const HEADER_TRACE_KEEP: &str = "x-trace-keep";

/// Maximum length of a `tracestate` value the framework passes through (contract §2).
pub const MAX_TRACESTATE_LEN: usize = 512;

/// How long after an outbox row was written a delivery still continues the producer's trace;
/// a later delivery starts a new trace linked back to the producer (contract §5).
pub const LATE_AFTER: SignedDuration = SignedDuration::from_hours(1);

const TRACEPARENT_LEN: usize = 55;
const STATE_KEY: &str = "fw";

/// Propagation context carried across process boundaries (`traceparent` + `tracestate`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SpanContext {
    /// 16-byte trace identifier.
    pub trace_id: TraceId,
    /// 8-byte span identifier.
    pub span_id: SpanId,
    /// W3C trace flags (bit `0x01` is `sampled`).
    pub flags: TraceFlags,
    /// Opaque `tracestate` header value (empty when absent).
    pub trace_state: String,
}

impl SpanContext {
    /// Constructs a [`SpanContext`] with no `tracestate`.
    #[must_use]
    pub fn new(trace_id: TraceId, span_id: SpanId, flags: TraceFlags) -> Self {
        Self {
            trace_id,
            span_id,
            flags,
            trace_state: String::new(),
        }
    }

    /// Returns an invalid (all-zero) [`SpanContext`].
    #[must_use]
    pub fn invalid() -> Self {
        Self::default()
    }

    /// Attaches a `tracestate` value (dropped if invalid per contract §2).
    #[must_use]
    pub fn with_trace_state(mut self, state: impl Into<String>) -> Self {
        let s = state.into();
        if valid_tracestate(&s) {
            self.trace_state = s;
        } else {
            self.trace_state.clear();
        }
        self
    }

    /// Reports whether both `trace_id` and `span_id` are non-zero.
    #[must_use]
    pub fn is_valid(&self) -> bool {
        !self.trace_id.is_zero() && !self.span_id.is_zero()
    }

    /// Reports whether the sampled flag (`0x01`) is set.
    #[must_use]
    pub fn is_sampled(&self) -> bool {
        self.flags.is_sampled()
    }

    /// Formats this context as a W3C version-`00` `traceparent` string.
    #[must_use]
    pub fn traceparent(&self) -> String {
        format_traceparent(self)
    }
}

/// Formats a [`SpanContext`] into a W3C Trace Context Level 1 `traceparent` header value
/// (`00-{trace_id}-{span_id}-{01|00}`).
///
/// Only bit 0 (`sampled`) of [`SpanContext::flags`] is emitted, per contract §2.
#[must_use]
pub fn format_traceparent(sc: &SpanContext) -> String {
    let flags = if sc.flags.is_sampled() { "01" } else { "00" };
    format!(
        "00-{}-{}-{flags}",
        sc.trace_id.to_hex(),
        sc.span_id.to_hex()
    )
}

/// Parses a W3C Trace Context Level 1 `traceparent` header value.
///
/// Follows contract §2 strictly:
/// - Version `00` must be exactly 55 bytes: `00-<32 lower hex>-<16 lower hex>-<2 lower hex>`.
/// - Higher versions (`01`..`fe`) accept 55 bytes or `55 + "-<trailing>"` (trailing fields ignored).
/// - Version `ff`, uppercase hex, all-zero trace/span IDs, or any other shape returns `None`.
/// - Only bit `0x01` (`sampled`) of the flags byte is preserved.
#[must_use]
pub fn parse_traceparent(s: &str) -> Option<SpanContext> {
    let bytes = s.as_bytes();
    if bytes.len() < TRACEPARENT_LEN || bytes[2] != b'-' || bytes[35] != b'-' || bytes[52] != b'-' {
        return None;
    }

    let mut version = [0u8; 1];
    if !decode_lower_hex(&mut version, s.get(0..2)?) || version[0] == 0xff {
        return None;
    }
    if version[0] == 0x00 && bytes.len() != TRACEPARENT_LEN {
        return None;
    }
    if bytes.len() > TRACEPARENT_LEN && bytes[TRACEPARENT_LEN] != b'-' {
        return None;
    }

    let mut trace_bytes = [0u8; 16];
    let mut span_bytes = [0u8; 8];
    let mut flag_bytes = [0u8; 1];
    if !decode_lower_hex(&mut trace_bytes, s.get(3..35)?)
        || !decode_lower_hex(&mut span_bytes, s.get(36..52)?)
        || !decode_lower_hex(&mut flag_bytes, s.get(53..55)?)
    {
        return None;
    }

    let trace_id = TraceId::from_bytes(trace_bytes);
    let span_id = SpanId::from_bytes(span_bytes);
    if trace_id.is_zero() || span_id.is_zero() {
        return None;
    }

    Some(SpanContext {
        trace_id,
        span_id,
        flags: TraceFlags::from_sampled((flag_bytes[0] & 0x01) == 0x01),
        trace_state: String::new(),
    })
}

/// Reports whether a `tracestate` string is valid for pass-through: at most 512 bytes of
/// visible ASCII (`0x20..=0x7e`).
#[must_use]
pub fn valid_tracestate(s: &str) -> bool {
    s.len() <= MAX_TRACESTATE_LEN && s.bytes().all(|b| (0x20..=0x7e).contains(&b))
}

/// Extracts W3C Trace Context (`traceparent` and `tracestate`) from an HTTP [`HeaderMap`].
///
/// More than one `traceparent` header or an invalid `traceparent` returns `None`.
/// An invalid `tracestate` is silently dropped while keeping the parsed `traceparent`.
#[must_use]
pub fn extract_headers(headers: &HeaderMap) -> Option<SpanContext> {
    let mut tp_values = headers.get_all(HEADER_TRACEPARENT).iter();
    let first = tp_values.next()?;
    if tp_values.next().is_some() {
        // More than one traceparent header is invalid (contract §2).
        return None;
    }
    let raw_tp = first.to_str().ok()?.trim();
    let mut sc = parse_traceparent(raw_tp)?;

    let mut ts_parts = Vec::new();
    let mut ts_valid_utf8 = true;
    for val in headers.get_all(HEADER_TRACESTATE) {
        match val.to_str() {
            Ok(s) => ts_parts.push(s),
            Err(_) => {
                ts_valid_utf8 = false;
                break;
            }
        }
    }
    if ts_valid_utf8 && !ts_parts.is_empty() {
        let joined = ts_parts.join(",");
        if valid_tracestate(&joined) {
            sc.trace_state = joined;
        }
    }
    Some(sc)
}

/// Extracts W3C Trace Context from a string map (case-insensitive key lookup).
#[must_use]
pub fn extract_map(headers: &BTreeMap<String, String>) -> Option<SpanContext> {
    let mut tp_matches = headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case(HEADER_TRACEPARENT))
        .map(|(_, v)| v.as_str());
    let raw_tp = tp_matches.next()?;
    if tp_matches.next().is_some() {
        return None;
    }
    let mut sc = parse_traceparent(raw_tp.trim())?;
    let ts_parts: Vec<&str> = headers
        .iter()
        .filter(|(k, _)| k.eq_ignore_ascii_case(HEADER_TRACESTATE))
        .map(|(_, v)| v.as_str())
        .collect();
    if !ts_parts.is_empty() {
        let joined = ts_parts.join(",");
        if valid_tracestate(&joined) {
            sc.trace_state = joined;
        }
    }
    Some(sc)
}

/// Injects `traceparent` (and `tracestate` when non-empty and valid) into a `BTreeMap`.
///
/// An invalid [`SpanContext`] writes nothing.
pub fn inject_headers(sc: &SpanContext, headers: &mut BTreeMap<String, String>) {
    if !sc.is_valid() {
        return;
    }
    headers.insert(HEADER_TRACEPARENT.to_owned(), format_traceparent(sc));
    if !sc.trace_state.is_empty() && valid_tracestate(&sc.trace_state) {
        headers.insert(HEADER_TRACESTATE.to_owned(), sc.trace_state.clone());
    }
}

/// Injects `traceparent` (and `tracestate` when non-empty and valid) into an HTTP [`HeaderMap`].
///
/// An invalid [`SpanContext`] writes nothing.
pub fn inject_http_headers(sc: &SpanContext, headers: &mut HeaderMap) {
    if !sc.is_valid() {
        return;
    }
    if let Ok(val) = HeaderValue::from_str(&format_traceparent(sc)) {
        headers.insert(HeaderName::from_static(HEADER_TRACEPARENT), val);
    }
    if !sc.trace_state.is_empty()
        && valid_tracestate(&sc.trace_state)
        && let Ok(val) = HeaderValue::from_str(&sc.trace_state)
    {
        headers.insert(HeaderName::from_static(HEADER_TRACESTATE), val);
    }
}

/// Injects trace headers for an outgoing HTTP request, stripping the framework's internal
/// `fw=t...` outbox timestamp entry from `tracestate` (contract §5).
pub fn inject_outgoing_http_headers(sc: &SpanContext, headers: &mut HeaderMap) {
    if !sc.is_valid() {
        return;
    }
    let clean_state = state_without_written_at(&sc.trace_state);
    let clean = SpanContext {
        trace_id: sc.trace_id,
        span_id: sc.span_id,
        flags: sc.flags,
        trace_state: clean_state,
    };
    inject_http_headers(&clean, headers);
}

/// Builds the JSON object for an outbox row's `headers` JSONB column (`{"traceparent": "...",
/// "tracestate": "..."}`), returning `Value::Null` when `sc` is invalid (contract §5).
///
/// Use [`outbox_headers_at`] when stamping the framework's `fw=t{seconds}` entry for late-delivery
/// detection.
#[must_use]
pub fn outbox_headers(sc: &SpanContext) -> Value {
    if !sc.is_valid() {
        return Value::Null;
    }
    let mut obj = Map::new();
    obj.insert(
        HEADER_TRACEPARENT.to_owned(),
        Value::String(format_traceparent(sc)),
    );
    if !sc.trace_state.is_empty() && valid_tracestate(&sc.trace_state) {
        obj.insert(
            HEADER_TRACESTATE.to_owned(),
            Value::String(sc.trace_state.clone()),
        );
    }
    Value::Object(obj)
}

/// Builds the JSON object for an outbox row's `headers` JSONB column with the `fw=t{seconds}`
/// entry prepended to `tracestate`, returning `Value::Null` when `sc` is invalid (contract §5).
#[must_use]
pub fn outbox_headers_at(sc: &SpanContext, written_at: Timestamp) -> Value {
    if !sc.is_valid() {
        return Value::Null;
    }
    let mut obj = Map::new();
    obj.insert(
        HEADER_TRACEPARENT.to_owned(),
        Value::String(format_traceparent(sc)),
    );
    obj.insert(
        HEADER_TRACESTATE.to_owned(),
        Value::String(state_written_at(&sc.trace_state, written_at)),
    );
    Value::Object(obj)
}

/// Returns `state` with `fw=t{unix_seconds}` placed first (replacing any existing `fw` entry).
///
/// Trailing entries are dropped if the result would exceed 512 bytes (contract §5).
#[must_use]
pub fn state_written_at(state: &str, written_at: Timestamp) -> String {
    let mut members = Vec::new();
    members.push(format!("{STATE_KEY}=t{}", written_at.as_second()));
    for raw in state.split(',') {
        let member = raw.trim();
        if let Some((key, _)) = member.split_once('=')
            && key != STATE_KEY
        {
            members.push(member.to_owned());
        }
    }
    while joined_len(&members) > MAX_TRACESTATE_LEN && members.len() > 1 {
        members.pop();
    }
    members.join(",")
}

/// Returns `state` with any `fw=...` entry removed (for outgoing HTTP calls, contract §5).
#[must_use]
pub fn state_without_written_at(state: &str) -> String {
    if !state.contains("fw=") {
        return state.to_owned();
    }
    let mut members = Vec::new();
    for raw in state.split(',') {
        let member = raw.trim();
        if let Some((key, _)) = member.split_once('=')
            && key != STATE_KEY
        {
            members.push(member);
        }
    }
    members.join(",")
}

/// Reads the `fw=t{unix_seconds}` timestamp from a `tracestate` string.
///
/// Returns `None` when absent or malformed.
#[must_use]
pub fn written_at(state: &str) -> Option<Timestamp> {
    for raw in state.split(',') {
        let Some((key, value)) = raw.trim().split_once('=') else {
            continue;
        };
        if key != STATE_KEY {
            continue;
        }
        let digits = value.strip_prefix('t')?;
        if digits.is_empty() || digits.len() > 12 || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let secs: i64 = digits.parse().ok()?;
        return Timestamp::from_second(secs).ok();
    }
    None
}

/// Reports whether a delivery carrying `state` arrived more than [`LATE_AFTER`] (1 hour) after
/// its outbox row was written. Returns `false` if no `fw` entry is present.
#[must_use]
pub fn is_late_delivery(state: &str, now: Timestamp) -> bool {
    written_at(state).is_some_and(|at| now.duration_since(at) > LATE_AFTER)
}

fn joined_len(members: &[String]) -> usize {
    if members.is_empty() {
        return 0;
    }
    members.iter().map(String::len).sum::<usize>() + (members.len() - 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TRACE_HEX: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
    const SPAN_HEX: &str = "00f067aa0ba902b7";

    #[test]
    fn parse_and_format_traceparent() {
        for flags in ["00", "01"] {
            let input = format!("00-{TRACE_HEX}-{SPAN_HEX}-{flags}");
            let sc = parse_traceparent(&input).unwrap();
            assert_eq!(sc.trace_id.to_hex(), TRACE_HEX);
            assert_eq!(sc.span_id.to_hex(), SPAN_HEX);
            assert_eq!(sc.is_sampled(), flags == "01");
            assert_eq!(format_traceparent(&sc), input);
        }
    }

    #[test]
    fn sampled_bit_only() {
        let sc = parse_traceparent(&format!("00-{TRACE_HEX}-{SPAN_HEX}-fe")).unwrap();
        assert!(!sc.is_sampled());
        assert_eq!(
            format_traceparent(&sc),
            format!("00-{TRACE_HEX}-{SPAN_HEX}-00")
        );

        let sc = parse_traceparent(&format!("00-{TRACE_HEX}-{SPAN_HEX}-03")).unwrap();
        assert!(sc.is_sampled());
        assert_eq!(
            format_traceparent(&sc),
            format!("00-{TRACE_HEX}-{SPAN_HEX}-01")
        );
    }

    #[test]
    fn invalid_traceparents_rejected() {
        let cases = [
            "".to_owned(),
            format!("00-{TRACE_HEX}-{SPAN_HEX}-0"),
            format!("ff-{TRACE_HEX}-{SPAN_HEX}-01"),
            format!("00-{TRACE_HEX}-{SPAN_HEX}-01-extra"),
            format!("01-{TRACE_HEX}-{SPAN_HEX}-01extra"),
            format!("00-{}-{SPAN_HEX}-01", TRACE_HEX.to_uppercase()),
            format!("00-{TRACE_HEX}-{}-01", SPAN_HEX.to_uppercase()),
            format!("00-{}-{SPAN_HEX}-01", "0".repeat(32)),
            format!("00-{TRACE_HEX}-{}-01", "0".repeat(16)),
            format!("00-{}-{SPAN_HEX}-01", "g".repeat(32)),
            format!("00-{TRACE_HEX}-{SPAN_HEX}-zz"),
            format!("00_{TRACE_HEX}_{SPAN_HEX}_01"),
            format!("0x-{TRACE_HEX}-{SPAN_HEX}-01"),
        ];
        for c in &cases {
            assert!(parse_traceparent(c).is_none(), "expected None for {c:?}");
        }
    }

    #[test]
    fn future_version_trailing_fields_ignored() {
        let sc =
            parse_traceparent(&format!("01-{TRACE_HEX}-{SPAN_HEX}-01-what-comes-later")).unwrap();
        assert_eq!(sc.trace_id.to_hex(), TRACE_HEX);
        assert!(sc.is_sampled());
        assert!(parse_traceparent(&format!("cc-{TRACE_HEX}-{SPAN_HEX}-00")).is_some());
    }

    #[test]
    fn extract_and_inject_headers() {
        let mut h = HeaderMap::new();
        h.insert(
            HeaderName::from_static("traceparent"),
            HeaderValue::from_str(&format!("00-{TRACE_HEX}-{SPAN_HEX}-01")).unwrap(),
        );
        h.append(
            HeaderName::from_static("tracestate"),
            HeaderValue::from_static("vendor=a"),
        );
        h.append(
            HeaderName::from_static("tracestate"),
            HeaderValue::from_static("other=b"),
        );
        let sc = extract_headers(&h).unwrap();
        assert_eq!(sc.trace_state, "vendor=a,other=b");

        let mut map = BTreeMap::new();
        inject_headers(&sc, &mut map);
        assert_eq!(
            map.get("traceparent").map(String::as_str),
            Some(format!("00-{TRACE_HEX}-{SPAN_HEX}-01").as_str())
        );
        assert_eq!(
            map.get("tracestate").map(String::as_str),
            Some("vendor=a,other=b")
        );

        let mut empty = BTreeMap::new();
        inject_headers(&SpanContext::invalid(), &mut empty);
        assert!(empty.is_empty());
    }

    #[test]
    fn duplicate_traceparent_header_is_rejected() {
        let mut h = HeaderMap::new();
        let val = HeaderValue::from_str(&format!("00-{TRACE_HEX}-{SPAN_HEX}-01")).unwrap();
        h.append(HeaderName::from_static("traceparent"), val.clone());
        h.append(HeaderName::from_static("traceparent"), val);
        assert!(extract_headers(&h).is_none());
    }

    #[test]
    fn outbox_headers_and_written_at() {
        let sc = parse_traceparent(&format!("00-{TRACE_HEX}-{SPAN_HEX}-01"))
            .unwrap()
            .with_trace_state("vendor=a, fw=t1 ,other=b");
        let ts = Timestamp::from_second(1_796_290_200).unwrap();
        let val = outbox_headers_at(&sc, ts);
        assert_eq!(val["traceparent"], format!("00-{TRACE_HEX}-{SPAN_HEX}-01"));
        assert_eq!(val["tracestate"], "fw=t1796290200,vendor=a,other=b");
        assert_eq!(written_at(val["tracestate"].as_str().unwrap()), Some(ts));
        assert_eq!(
            state_without_written_at(val["tracestate"].as_str().unwrap()),
            "vendor=a,other=b"
        );
        assert_eq!(outbox_headers(&SpanContext::invalid()), Value::Null);
    }
}
