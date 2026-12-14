//! RFC 8707 resource URI canonicalization (`docs/contracts/mcp.md` §4.4 & §4.5).

use std::net::{Ipv4Addr, Ipv6Addr};

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Maximum length of a canonical resource URI stored by the FlowCatalyst platform.
pub const MAX_RESOURCE_LENGTH: usize = 500;

const PATH_ALLOWED_EXTRA: &[u8] = b"-._~!$&'()*+,;=:@/";

/// Reason a URI was refused by [`canonical_resource`].
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{reason}")]
pub struct ResourceUriError {
    reason: String,
}

impl ResourceUriError {
    fn new(reason: impl Into<String>) -> Self {
        Self {
            reason: reason.into(),
        }
    }

    /// Human-readable reason, phrased to follow "the URI" in a sentence (e.g. `"has a query"`).
    #[must_use]
    pub fn reason(&self) -> &str {
        &self.reason
    }
}

/// Protected resource declaration synced to the FlowCatalyst platform (`RESOURCES` category,
/// `POST /api/applications/{app}/resources/sync`, MCP contract §4.5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtectedResource {
    /// Canonical resource URI (`aud` claim on RFC 8707 resource tokens).
    pub uri: String,
    /// Human-readable display name shown when approving an agent (`"{app} tools"`).
    pub name: String,
}

/// Returns the canonical form of an RFC 8707 resource URI (`docs/contracts/mcp.md` §4.4,
/// checked against `conformance/mcp/resource-uris.json`).
///
/// The scheme and host are lower-cased, default ports (`:443` for `https`, `:80` for `http`) and
/// a path of exactly `"/"` are dropped, and the remainder of the path is preserved verbatim.
///
/// Accepted URIs must be `https` (or `http` on `localhost`, `127.0.0.0/8`, or `[::1]`) with a
/// valid host, no userinfo, no query, no fragment, printable ASCII characters only, valid RFC 3986
/// path characters with well-formed percent-escapes, and canonical length at most
/// [`MAX_RESOURCE_LENGTH`].
///
/// # Errors
///
/// Returns [`ResourceUriError`] describing why `raw` is not acceptable as a resource URI.
pub fn canonical_resource(raw: &str) -> Result<String, ResourceUriError> {
    if raw.is_empty() {
        return Err(ResourceUriError::new("is empty"));
    }
    if raw.len() > 2 * MAX_RESOURCE_LENGTH {
        return Err(ResourceUriError::new("is too long"));
    }
    for b in raw.bytes() {
        if b <= 0x20 || b >= 0x7f || b == b'\\' {
            return Err(ResourceUriError::new(
                "contains a space, a control character, a backslash or a character outside ASCII",
            ));
        }
    }
    if raw.contains('#') {
        return Err(ResourceUriError::new("has a fragment"));
    }
    if raw.contains('?') {
        return Err(ResourceUriError::new("has a query"));
    }

    let Some((raw_scheme, rest)) = raw.split_once("://") else {
        return Err(ResourceUriError::new("is not an absolute URI with a host"));
    };
    if raw_scheme.is_empty() || !raw_scheme.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(ResourceUriError::new("is not an absolute URI with a host"));
    }
    let scheme = raw_scheme.to_ascii_lowercase();

    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, ""),
    };
    if authority.contains('@') {
        return Err(ResourceUriError::new("has user information"));
    }

    let (raw_host, raw_port, ipv6) = split_authority(authority)?;
    check_path(path)?;

    let host = raw_host.to_ascii_lowercase();
    match scheme.as_str() {
        "https" => {}
        "http" => {
            if !is_loopback_host(&host, ipv6) {
                return Err(ResourceUriError::new(
                    "must use https (http only on localhost, 127.0.0.1 or [::1])",
                ));
            }
        }
        _ => return Err(ResourceUriError::new("must use https")),
    }

    let port = if (scheme == "https" && raw_port == "443") || (scheme == "http" && raw_port == "80")
    {
        ""
    } else {
        raw_port
    };

    let mut out = String::with_capacity(raw.len());
    out.push_str(&scheme);
    out.push_str("://");
    if ipv6 {
        out.push('[');
        out.push_str(&host);
        out.push(']');
    } else {
        out.push_str(&host);
    }
    if !port.is_empty() {
        out.push(':');
        out.push_str(port);
    }
    if path != "/" {
        out.push_str(path);
    }

    if out.len() > MAX_RESOURCE_LENGTH {
        return Err(ResourceUriError::new("is longer than 500 characters"));
    }
    Ok(out)
}

fn split_authority(authority: &str) -> Result<(&str, &str, bool), ResourceUriError> {
    const NO_HOST: &str = "has no usable host";
    if let Some(rest) = authority.strip_prefix('[') {
        let Some(end) = rest.find(']') else {
            return Err(ResourceUriError::new(NO_HOST));
        };
        let host = &rest[..end];
        let after = &rest[end + 1..];
        if !host.contains(':')
            || !host
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
            || host.parse::<Ipv6Addr>().is_err()
        {
            return Err(ResourceUriError::new(NO_HOST));
        }
        let port = if after.is_empty() {
            ""
        } else if let Some(p) = after.strip_prefix(':') {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                return Err(ResourceUriError::new("has a malformed port"));
            }
            p
        } else {
            return Err(ResourceUriError::new("has a malformed port"));
        };
        return Ok((host, port, true));
    }

    let (host, port, has_port) = match authority.split_once(':') {
        Some((h, p)) => (h, p, true),
        None => (authority, "", false),
    };
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.' || b == b'_')
    {
        return Err(ResourceUriError::new(NO_HOST));
    }
    if has_port && !port.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ResourceUriError::new("has a malformed port"));
    }
    Ok((host, port, false))
}

fn check_path(path: &str) -> Result<(), ResourceUriError> {
    let bytes = path.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphanumeric() || PATH_ALLOWED_EXTRA.contains(&b) {
            i += 1;
        } else if b == b'%' {
            if i + 2 < bytes.len()
                && bytes[i + 1].is_ascii_hexdigit()
                && bytes[i + 2].is_ascii_hexdigit()
            {
                i += 3;
            } else {
                return Err(ResourceUriError::new("has a malformed percent-escape"));
            }
        } else {
            return Err(ResourceUriError::new(
                "has a character in its path that must be percent-encoded",
            ));
        }
    }
    Ok(())
}

fn is_loopback_host(host: &str, ipv6: bool) -> bool {
    if ipv6 {
        return host.parse::<Ipv6Addr>().is_ok_and(|ip| {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        });
    }
    if host == "localhost" {
        return true;
    }
    host.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback())
}

/// Splits a canonical resource URI (`scheme://host[:port][path]`) into `(origin, path)`.
pub(crate) fn split_canonical_origin_path(canonical: &str) -> (&str, &str) {
    let after_scheme = canonical.find("://").map_or(0, |i| i + 3);
    match canonical[after_scheme..].find('/') {
        Some(rel) => {
            let idx = after_scheme + rel;
            (&canonical[..idx], &canonical[idx..])
        }
        None => (canonical, ""),
    }
}
