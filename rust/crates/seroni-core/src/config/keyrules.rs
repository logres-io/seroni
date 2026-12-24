//! Removed-key and claimed-component rules (config-and-code contract sections 5 and 8, applied to
//! the names in files and the environment by env-files contract section 5).

use crate::problem::Problem;

pub(crate) const GUIDE_HINT: &str = " (see /framework/core/config/#migrating-older-configuration)";

/// A configuration key whose behaviour moved to code (config-and-code contract section 5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemovedKey {
    /// Dotted segments; `*` matches one segment (an instance name). A key matches when its
    /// leading segments match, so `"locks"` matches every key under it; the environment variable
    /// of a key matches the same way.
    pub pattern: String,
    /// The module the key belonged to, named in the problem.
    pub module: String,
    /// Where the behaviour is given now.
    pub moved_to: String,
}

impl RemovedKey {
    /// Creates a removed-key rule.
    #[must_use]
    pub fn new(
        pattern: impl Into<String>,
        module: impl Into<String>,
        moved_to: impl Into<String>,
    ) -> Self {
        Self {
            pattern: pattern.into(),
            module: module.into(),
            moved_to: moved_to.into(),
        }
    }

    pub(crate) fn valid(&self) -> bool {
        if self.moved_to.trim().is_empty() {
            return false;
        }
        self.pattern
            .split('.')
            .all(|seg| seg == "*" || is_component_segment(seg))
    }

    pub(crate) fn matches(&self, key: &str) -> bool {
        let mut ks = key.split('.');
        for pat in self.pattern.split('.') {
            let Some(k) = ks.next() else {
                return false;
            };
            if pat != "*" && pat != k {
                return false;
            }
        }
        true
    }
}

/// A module's claim on a top-level component: every name under it in a file must be the
/// environment variable of a declared setting, or start-up fails (config-and-code contract
/// section 5 and env-files contract section 5, rule 2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComponentClaim {
    /// The claiming module id.
    pub module: String,
    /// The top-level component name (first segment of a key).
    pub component: String,
}

/// Checks applied to the names found in files and the environment.
#[derive(Debug, Clone, Default)]
pub struct KeyRules {
    /// Removed keys that fail start-up naming where they moved.
    pub removed: Vec<RemovedKey>,
    /// Claimed components whose unknown keys fail start-up.
    pub claims: Vec<ComponentClaim>,
    /// Claimed legacy components (config-and-code contract section 8a, item 9): under one, the
    /// legacy keys of declared settings are the declared set, and any other key fails start-up.
    pub legacy_claims: Vec<ComponentClaim>,
}

impl KeyRules {
    /// No rules applied (the raw loader, as the conformance vector exercises it).
    #[must_use]
    pub fn none() -> Self {
        Self::default()
    }

    /// The framework's removed-key list plus module component claims.
    #[must_use]
    pub fn framework(claims: Vec<ComponentClaim>) -> Self {
        Self {
            removed: framework_removed_keys(),
            claims,
            legacy_claims: Vec::new(),
        }
    }

    /// The same rules with these legacy component claims.
    #[must_use]
    pub fn with_legacy_claims(mut self, legacy_claims: Vec<ComponentClaim>) -> Self {
        self.legacy_claims = legacy_claims;
        self
    }
}

pub(crate) fn is_component_segment(seg: &str) -> bool {
    let b = seg.as_bytes();
    !b.is_empty()
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
}

/// The framework's removed keys (config-and-code contract section 8), most specific patterns
/// first.
#[must_use]
pub fn framework_removed_keys() -> Vec<RemovedKey> {
    let mut l = Vec::new();
    let mut k = |pattern: &str, module: &str, moved_to: &str| {
        l.push(RemovedKey::new(pattern, module, moved_to));
    };

    k(
        "database.instances.*.driver",
        "database",
        "nothing: PostgreSQL is the only database driver",
    );
    k(
        "redis.instances.*.driver",
        "redis",
        "nothing: one Redis driver",
    );
    k(
        "database.default",
        "database",
        "the first instance named in code: DatabaseModule::with_instances([\"main\", ...])",
    );
    k(
        "redis.default",
        "redis",
        "the first instance named in code: RedisModule::with_instances([\"main\", ...])",
    );

    let locks = "Locks::builder(boot).store(name, ...).build()";
    k(
        "locks.default",
        "locks",
        "Locks::builder(boot).default_store(name)",
    );
    for s in ["driver", "database", "connection", "prefix"] {
        k(&format!("locks.instances.*.{s}"), "locks", locks);
    }
    k("locks", "locks", locks);

    let http_clients = "HTTP clients are registered in code with HttpClients::register(...); deployment URLs and secrets come from the application's own declared settings";
    k("http-clients.default", "http-client", http_clients);
    k("http-clients.instances.*", "http-client", http_clients);
    k("http-clients", "http-client", http_clients);

    let secrets = "Secrets::builder(boot).store(name, ...).build()";
    k(
        "secrets.default",
        "secrets",
        "Secrets::builder(boot).default_store(name)",
    );
    for s in [
        "driver",
        "directory",
        "prefix",
        "max-bytes",
        "cache-ttl",
        "cache-max",
    ] {
        k(&format!("secrets.instances.*.{s}"), "secrets", secrets);
    }
    k("secrets", "secrets", secrets);

    let limiters = "rate limiters built in code: MemoryRateLimiter::new / RedisRateLimiter::new";
    k("rate-limits.default", "rate-limit", limiters);
    for s in [
        "driver",
        "limit",
        "period",
        "burst",
        "max-keys",
        "connection",
        "prefix",
    ] {
        k(
            &format!("rate-limits.instances.*.{s}"),
            "rate-limit",
            limiters,
        );
    }
    k("rate-limits", "rate-limit", limiters);

    l
}

pub(crate) fn moved_to(r: &RemovedKey, key: &str, source: &str) -> Problem {
    Problem::new(
        Some(&r.module),
        Some(key),
        format!("moved to code: {}{GUIDE_HINT}", r.moved_to),
    )
    .with_source(source)
}

pub(crate) fn expand_pattern(segments: &[&str], file_keys: &[&str]) -> Vec<String> {
    let mut prefixes = vec![String::new()];
    for &seg in segments {
        let mut next = Vec::new();
        for prefix in &prefixes {
            if seg != "*" {
                if prefix.is_empty() {
                    next.push(seg.to_owned());
                } else {
                    next.push(format!("{prefix}.{seg}"));
                }
                continue;
            }
            let head = format!("{prefix}.");
            let mut names = Vec::new();
            for &k in file_keys {
                if let Some(rest) = k.strip_prefix(&head) {
                    let name = rest.split('.').next().unwrap_or(rest);
                    if !names.contains(&name) {
                        names.push(name);
                    }
                }
            }
            for name in names {
                next.push(format!("{head}{name}"));
            }
        }
        prefixes = next;
    }
    prefixes
}
