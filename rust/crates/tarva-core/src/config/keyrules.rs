//! Removed-key and claimed-component checks (config-and-code contract sections 5 and 8).

use std::collections::{BTreeMap, HashSet};

use super::Sources;
use super::key::env_name;
use super::raw::Leaf;
use crate::problem::Problem;

const GUIDE_HINT: &str = " (see the guide page migrating-config-to-code)";

/// A configuration key whose behaviour moved to code (config-and-code contract section 5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemovedKey {
    /// Dotted segments; `*` matches one segment (an instance name). In a file a key matches when
    /// its leading segments match, so `"locks"` matches every key under it.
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

    fn valid(&self) -> bool {
        if self.moved_to.trim().is_empty() {
            return false;
        }
        self.pattern
            .split('.')
            .all(|seg| seg == "*" || is_component_segment(seg))
    }

    fn matches(&self, key: &str) -> bool {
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

/// A module's claim on a top-level component: every key under it in a file must be declared by
/// some module, or start-up fails (config-and-code contract section 5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComponentClaim {
    /// The claiming module id.
    pub module: String,
    /// The top-level component name (first segment of a key).
    pub component: String,
}

/// Checks applied to keys found in files and the environment.
#[derive(Debug, Clone, Default)]
pub struct KeyRules {
    /// Removed keys that fail start-up naming where they moved.
    pub removed: Vec<RemovedKey>,
    /// Claimed components whose unknown keys fail start-up.
    pub claims: Vec<ComponentClaim>,
}

impl KeyRules {
    /// No rules applied (used by raw loader conformance tests).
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
        }
    }
}

fn is_component_segment(seg: &str) -> bool {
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

    let named =
        "nothing: clients are named in code via HttpClientModule::builder().client(name, ...)";
    k("http-clients.default", "http-client", named);
    k("http-clients.instances.*.driver", "http-client", named);
    k(
        "http-clients.instances.*.connect-timeout",
        "http-client",
        "the client's options: HttpClientOptions::connect_timeout",
    );
    k(
        "http-clients.instances.*.request-timeout",
        "http-client",
        "the client's options: HttpClientOptions::request_timeout",
    );
    k(
        "http-clients.instances.*.max-response-bytes",
        "http-client",
        "the client's options: HttpClientOptions::max_response_bytes",
    );
    for s in [
        "max-attempts",
        "initial-backoff",
        "max-backoff",
        "max-retry-after",
    ] {
        k(
            &format!("http-clients.instances.*.retry.{s}"),
            "http-client",
            "the client's options: HttpClientOptions::retry (RetryPolicy)",
        );
    }
    k(
        "http-clients.instances.*.retry",
        "http-client",
        "the client's options: HttpClientOptions::retry (RetryPolicy)",
    );
    for s in ["type", "method", "scope", "audience", "name"] {
        k(
            &format!("http-clients.instances.*.auth.{s}"),
            "http-client",
            "the client's options: HttpClientOptions::auth (ClientAuth)",
        );
    }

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

pub(crate) fn check(
    rules: &KeyRules,
    declared_by: &BTreeMap<String, String>,
    sources: &Sources,
    problems: &mut Vec<Problem>,
) {
    if rules.removed.is_empty() && rules.claims.is_empty() {
        return;
    }

    for r in &rules.removed {
        if !r.valid() {
            problems.push(Problem::new(
                Some(&r.module),
                Some(&r.pattern),
                "invalid removed-key pattern",
            ));
        }
    }

    let mut claimed_by: BTreeMap<&str, &str> = BTreeMap::new();
    for c in &rules.claims {
        if !is_component_segment(&c.component) {
            problems.push(Problem::new(
                Some(&c.module),
                Some(&c.component),
                "a claimed component must match [a-z][a-z0-9_-]*",
            ));
            continue;
        }
        if let Some(earlier) = claimed_by.get(c.component.as_str()) {
            problems.push(Problem::new(
                Some(&c.module),
                Some(&c.component),
                format!(
                    "component '{}' is already claimed by module '{earlier}'",
                    c.component
                ),
            ));
            continue;
        }
        claimed_by.insert(&c.component, &c.module);
    }

    let mut reported: HashSet<String> = HashSet::new();
    for (key, leaf) in &sources.leaves {
        if declared_by.contains_key(key) || empty_above_declared(key, leaf, declared_by) {
            continue;
        }
        if let Some(r) = rules.removed.iter().find(|r| r.valid() && r.matches(key)) {
            problems.push(moved_to(r, key, &leaf.source));
            reported.insert(key.clone());
            continue;
        }
        let component = key.split('.').next().unwrap_or(key);
        if let Some(claimer) = claimed_by.get(component) {
            problems.push(
                Problem::new(
                    Some(claimer),
                    Some(key),
                    format!(
                        "unknown key: component '{component}' belongs to module '{claimer}', which reads {}",
                        declared_under(component, declared_by)
                    ),
                )
                .with_source(leaf.source.clone()),
            );
            reported.insert(key.clone());
        }
    }

    // Check environment variables for removed patterns of >= 2 segments without scanning the env.
    let file_keys: Vec<&str> = sources.leaves.keys().map(String::as_str).collect();
    for r in &rules.removed {
        if !r.valid() {
            continue;
        }
        let segments: Vec<&str> = r.pattern.split('.').collect();
        if segments.len() < 2 {
            continue;
        }
        for key in expand_pattern(&segments, &file_keys) {
            if declared_by.contains_key(&key) || reported.contains(&key) {
                continue;
            }
            let var = env_name(&key);
            if sources.env.get(&var).is_some() {
                problems.push(moved_to(r, &key, &format!("environment variable {var}")));
                reported.insert(key);
            }
        }
    }
}

fn moved_to(r: &RemovedKey, key: &str, source: &str) -> Problem {
    Problem::new(
        Some(&r.module),
        Some(key),
        format!("moved to code: {}{GUIDE_HINT}", r.moved_to),
    )
    .with_source(source)
}

fn empty_above_declared(key: &str, leaf: &Leaf, declared_by: &BTreeMap<String, String>) -> bool {
    if leaf.value.is_some() {
        return false;
    }
    let prefix = format!("{key}.");
    declared_by.keys().any(|d| d.starts_with(&prefix))
}

fn declared_under(component: &str, declared_by: &BTreeMap<String, String>) -> String {
    let prefix = format!("{component}.");
    let mut keys: Vec<&str> = declared_by
        .keys()
        .filter(|d| d.starts_with(&prefix))
        .map(String::as_str)
        .collect();
    if keys.is_empty() {
        return "no key under it (its behaviour is set in code)".to_owned();
    }
    keys.sort_unstable();
    format!("only {}", keys.join(", "))
}

fn expand_pattern(segments: &[&str], file_keys: &[&str]) -> Vec<String> {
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
