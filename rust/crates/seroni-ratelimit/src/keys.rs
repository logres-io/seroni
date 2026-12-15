//! Request key resolvers (`docs/contracts/rate-limiting.md` section 4).

use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;

use seroni_http::Request;
use sha2::{Digest, Sha256};

use crate::policy::RateLimitError;

const SHARED_KEY: &str = "-";
const MAX_KEY_UTF16: usize = 200;

/// Resolves a rate-limit bucket key from an incoming [`Request`].
///
/// Returning `None` or `""` maps to the shared bucket `"-"`. Keys longer than 200 UTF-16 code
/// units are replaced with `"sha256:<hex>"`.
pub type KeyFn = Arc<dyn Fn(&Request) -> Option<String> + Send + Sync>;

/// Keys by the peer IP address (never reads proxy headers); IPv6 addresses are grouped by `/64`.
pub fn client_address() -> KeyFn {
    Arc::new(|req: &Request| normalise_ip(peer_addr(req)))
}

/// Keys by `X-Forwarded-For` (`trusted_proxies` entries from the right, `1..=10`), falling back to
/// the connection peer address when absent or malformed.
pub fn forwarded_for(trusted_proxies: usize) -> Result<KeyFn, RateLimitError> {
    if !(1..=10).contains(&trusted_proxies) {
        return Err(RateLimitError::InvalidArgument(
            "trusted_proxies must be 1 to 10".to_owned(),
        ));
    }
    Ok(Arc::new(move |req: &Request| {
        let mut entries = Vec::new();
        for hv in req.headers.get_all("x-forwarded-for") {
            if let Ok(line) = hv.to_str() {
                entries.extend(java_split(line));
            }
        }
        if entries.len() >= trusted_proxies {
            let idx = entries.len() - trusted_proxies;
            if let Some(norm) = normalise_ip(&entries[idx]) {
                return Some(norm);
            }
        }
        normalise_ip(peer_addr(req))
    }))
}

/// Keys by a header's value hashed as `"h:<sha256 hex>"`.
pub fn header(name: impl Into<String>) -> KeyFn {
    let lower = name.into().to_ascii_lowercase();
    Arc::new(move |req: &Request| {
        let val = req
            .headers
            .get(lower.as_str())
            .and_then(|v| v.to_str().ok())?;
        if val.is_empty() {
            return None;
        }
        Some(format!("h:{}", sha256_hex(val)))
    })
}

/// Keys by `Context::client()` (`"c:<client>"`); use on authenticated routes.
pub fn client() -> KeyFn {
    Arc::new(|req: &Request| {
        req.context()
            .map(|cx| format!("c:{}", cx.client().as_str()))
    })
}

/// Keys by `Context::principal()` (`"p:<principal>"`); use on authenticated routes.
pub fn principal() -> KeyFn {
    Arc::new(|req: &Request| {
        req.context()
            .and_then(seroni_core::Context::principal)
            .map(|p| format!("p:{}", p.as_str()))
    })
}

/// Applies a [`KeyFn`] and normalizes empty/overlong keys per contract.
pub fn resolve_key(key_fn: &KeyFn, req: &Request) -> String {
    let Some(raw) = key_fn(req).filter(|s| !s.is_empty()) else {
        return SHARED_KEY.to_owned();
    };
    if raw.encode_utf16().count() > MAX_KEY_UTF16 {
        format!("sha256:{}", sha256_hex(&raw))
    } else {
        raw
    }
}

fn peer_addr(req: &Request) -> &str {
    let Some(remote) = req.remote_addr.as_deref() else {
        return "";
    };
    if let Ok(sa) = remote.parse::<SocketAddr>() {
        // Strip port by slicing if possible, else handle in normalise_ip.
        let _ = sa;
        if let Some(rest) = remote.strip_prefix('[')
            && let Some((host, _)) = rest.split_once("]:")
        {
            return host;
        }
        if remote.matches(':').count() == 1
            && let Some((host, _)) = remote.rsplit_once(':')
        {
            return host;
        }
    }
    remote
}

/// Normalizes an IPv4 or IPv6 literal (`ip:<v4>` or `ip6:<first 8 bytes hex>::/64`).
pub(crate) fn normalise_ip(text: &str) -> Option<String> {
    if text.is_empty() || text.len() > 64 {
        return None;
    }
    let literal = text
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(text);
    // Reject zone ids (e.g. `fe80::1%eth0`) cleanly since `IpAddr::parse` rejects them too.
    let addr: IpAddr = literal.parse().ok()?;
    match addr {
        IpAddr::V4(v4) => Some(format!("ip:{v4}")),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return Some(format!("ip:{mapped}"));
            }
            let octets = v6.octets();
            Some(format!("ip6:{}::/64", hex::encode(&octets[..8])))
        }
    }
}

fn sha256_hex(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}

/// Matches Java `String.split(",")` trailing-empty-drop semantics on `X-Forwarded-For`.
fn java_split(line: &str) -> Vec<String> {
    if line.is_empty() {
        return vec![String::new()];
    }
    let mut parts: Vec<&str> = line.split(',').collect();
    while parts.last() == Some(&"") {
        parts.pop();
    }
    parts.into_iter().map(|p| p.trim().to_owned()).collect()
}
