//! Trace IDs, span IDs, trace flags, and seeded/random ID generation
//! (`docs/contracts/tracing.md` §1).

use std::fmt;
use std::str::FromStr;
use std::sync::{Mutex, PoisonError};

use rand::rngs::StdRng;
use rand::{RngCore, SeedableRng};
use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use thiserror::Error;

/// Error returned when parsing a [`TraceId`] or [`SpanId`] from hexadecimal text.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("invalid {kind}: {reason}")]
pub struct ParseIdError {
    kind: &'static str,
    reason: &'static str,
}

/// A 16-byte W3C trace identifier, rendered as 32 lowercase hexadecimal characters.
///
/// The all-zero identifier is invalid per W3C Trace Context Level 1.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct TraceId([u8; 16]);

impl TraceId {
    /// The invalid all-zero trace identifier.
    pub const ZERO: Self = Self([0; 16]);

    /// Wraps 16 raw bytes as a [`TraceId`].
    #[must_use]
    pub const fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    /// Returns the underlying 16 bytes.
    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }

    /// Reports whether all 16 bytes are zero (invalid).
    #[must_use]
    pub fn is_zero(&self) -> bool {
        self.0 == [0; 16]
    }

    /// Parses 32 lowercase hexadecimal characters into a non-zero [`TraceId`].
    #[must_use]
    pub fn parse_hex(s: &str) -> Option<Self> {
        let mut bytes = [0u8; 16];
        if !decode_lower_hex(&mut bytes, s) {
            return None;
        }
        let id = Self(bytes);
        if id.is_zero() { None } else { Some(id) }
    }

    /// Encodes the trace identifier as 32 lowercase hexadecimal characters.
    #[must_use]
    pub fn to_hex(&self) -> String {
        encode_lower_hex(&self.0)
    }
}

impl fmt::Display for TraceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Debug for TraceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "TraceId({})", self.to_hex())
    }
}

impl FromStr for TraceId {
    type Err = ParseIdError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse_hex(s).ok_or(ParseIdError {
            kind: "trace id",
            reason: "must be 32 lowercase hex characters and not all zero",
        })
    }
}

impl Serialize for TraceId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_hex())
    }
}

impl<'de> Deserialize<'de> for TraceId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Self::from_str(&text).map_err(DeError::custom)
    }
}

/// An 8-byte W3C span identifier, rendered as 16 lowercase hexadecimal characters.
///
/// The all-zero identifier is invalid per W3C Trace Context Level 1.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Default)]
pub struct SpanId([u8; 8]);

impl SpanId {
    /// The invalid all-zero span identifier.
    pub const ZERO: Self = Self([0; 8]);

    /// Wraps 8 raw bytes as a [`SpanId`].
    #[must_use]
    pub const fn from_bytes(bytes: [u8; 8]) -> Self {
        Self(bytes)
    }

    /// Returns the underlying 8 bytes.
    #[must_use]
    pub const fn as_bytes(&self) -> &[u8; 8] {
        &self.0
    }

    /// Reports whether all 8 bytes are zero (invalid).
    #[must_use]
    pub fn is_zero(&self) -> bool {
        self.0 == [0; 8]
    }

    /// Parses 16 lowercase hexadecimal characters into a non-zero [`SpanId`].
    #[must_use]
    pub fn parse_hex(s: &str) -> Option<Self> {
        let mut bytes = [0u8; 8];
        if !decode_lower_hex(&mut bytes, s) {
            return None;
        }
        let id = Self(bytes);
        if id.is_zero() { None } else { Some(id) }
    }

    /// Encodes the span identifier as 16 lowercase hexadecimal characters.
    #[must_use]
    pub fn to_hex(&self) -> String {
        encode_lower_hex(&self.0)
    }
}

impl fmt::Display for SpanId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Debug for SpanId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "SpanId({})", self.to_hex())
    }
}

impl FromStr for SpanId {
    type Err = ParseIdError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse_hex(s).ok_or(ParseIdError {
            kind: "span id",
            reason: "must be 16 lowercase hex characters and not all zero",
        })
    }
}

impl Serialize for SpanId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_hex())
    }
}

impl<'de> Deserialize<'de> for SpanId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Self::from_str(&text).map_err(DeError::custom)
    }
}

/// W3C `trace-flags` byte (bit `0x01` is `sampled`).
#[derive(Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct TraceFlags(u8);

impl TraceFlags {
    /// No flags set (`0x00`).
    pub const NONE: Self = Self(0x00);
    /// Sampled bit set (`0x01`).
    pub const SAMPLED: Self = Self(0x01);

    /// Wraps raw flag bits.
    #[must_use]
    pub const fn new(bits: u8) -> Self {
        Self(bits)
    }

    /// Constructs flags from the `sampled` boolean (`0x01` if true, `0x00` if false).
    #[must_use]
    pub const fn from_sampled(sampled: bool) -> Self {
        if sampled { Self::SAMPLED } else { Self::NONE }
    }

    /// Returns the raw flags byte.
    #[must_use]
    pub const fn bits(self) -> u8 {
        self.0
    }

    /// Reports whether the sampled bit (`0x01`) is set.
    #[must_use]
    pub const fn is_sampled(self) -> bool {
        (self.0 & 0x01) == 0x01
    }

    /// Returns a copy with the sampled bit set or cleared.
    #[must_use]
    pub const fn with_sampled(self, sampled: bool) -> Self {
        if sampled {
            Self(self.0 | 0x01)
        } else {
            Self(self.0 & !0x01)
        }
    }
}

impl fmt::Debug for TraceFlags {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "TraceFlags({:02x})", self.0)
    }
}

impl fmt::Display for TraceFlags {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:02x}", self.0)
    }
}

/// Thread-safe generator for random non-zero [`TraceId`] and [`SpanId`] values.
///
/// Production code uses [`IdGenerator::new`] (seeded from the OS CSPRNG); tests use
/// [`IdGenerator::seeded`] for deterministic IDs.
pub struct IdGenerator {
    rng: Mutex<StdRng>,
}

impl fmt::Debug for IdGenerator {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("IdGenerator(..)")
    }
}

impl Default for IdGenerator {
    fn default() -> Self {
        Self::new()
    }
}

impl IdGenerator {
    /// Creates a generator seeded from the operating system's cryptographic random source.
    #[must_use]
    pub fn new() -> Self {
        Self {
            rng: Mutex::new(StdRng::from_os_rng()),
        }
    }

    /// Creates a deterministic generator from a 32-byte seed (for tests).
    #[must_use]
    pub fn seeded(seed: [u8; 32]) -> Self {
        Self {
            rng: Mutex::new(StdRng::from_seed(seed)),
        }
    }

    /// Generates a new non-zero [`TraceId`].
    #[must_use]
    pub fn trace_id(&self) -> TraceId {
        let mut rng = self.rng.lock().unwrap_or_else(PoisonError::into_inner);
        let mut bytes = [0u8; 16];
        loop {
            rng.fill_bytes(&mut bytes);
            let id = TraceId(bytes);
            if !id.is_zero() {
                return id;
            }
        }
    }

    /// Generates a new non-zero [`SpanId`].
    #[must_use]
    pub fn span_id(&self) -> SpanId {
        let mut rng = self.rng.lock().unwrap_or_else(PoisonError::into_inner);
        let mut bytes = [0u8; 8];
        loop {
            rng.fill_bytes(&mut bytes);
            let id = SpanId(bytes);
            if !id.is_zero() {
                return id;
            }
        }
    }
}

/// Decodes strictly lowercase hexadecimal ASCII into `dst`.
pub(crate) fn decode_lower_hex(dst: &mut [u8], src: &str) -> bool {
    let bytes = src.as_bytes();
    if bytes.len() != dst.len() * 2 {
        return false;
    }
    let (pairs, _) = bytes.as_chunks::<2>();
    for (out, chunk) in dst.iter_mut().zip(pairs) {
        let Some(hi) = nibble(chunk[0]) else {
            return false;
        };
        let Some(lo) = nibble(chunk[1]) else {
            return false;
        };
        *out = (hi << 4) | lo;
    }
    true
}

fn nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

fn encode_lower_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(char::from(HEX[usize::from(b >> 4)]));
        out.push(char::from(HEX[usize::from(b & 0x0f)]));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trace_and_span_id_round_trip() {
        let tid = TraceId::parse_hex("4bf92f3577b34da6a3ce929d0e0e4736").unwrap();
        assert_eq!(tid.to_string(), "4bf92f3577b34da6a3ce929d0e0e4736");
        assert!(!tid.is_zero());

        let sid = SpanId::parse_hex("00f067aa0ba902b7").unwrap();
        assert_eq!(sid.to_string(), "00f067aa0ba902b7");
        assert!(!sid.is_zero());

        // Reject all-zero and uppercase
        assert!(TraceId::parse_hex(&"0".repeat(32)).is_none());
        assert!(SpanId::parse_hex(&"0".repeat(16)).is_none());
        assert!(TraceId::parse_hex("4BF92F3577B34DA6A3CE929D0E0E4736").is_none());
        assert!(SpanId::parse_hex("00F067AA0BA902B7").is_none());
    }

    #[test]
    fn seeded_generator_is_deterministic_and_non_zero() {
        let a = IdGenerator::seeded([42; 32]);
        let b = IdGenerator::seeded([42; 32]);
        for _ in 0..16 {
            let t1 = a.trace_id();
            let t2 = b.trace_id();
            assert_eq!(t1, t2);
            assert!(!t1.is_zero());

            let s1 = a.span_id();
            let s2 = b.span_id();
            assert_eq!(s1, s2);
            assert!(!s1.is_zero());
        }
    }
}
