//! Deterministic 4-step feature flag evaluation (`docs/contracts/flags.md` section 4).

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use seroni_core::Context;
use sha2::{Digest, Sha256};

use crate::flag::{FlagDefinition, FlagValue, ValueType};

/// Explains which evaluation step produced a [`EvalResult`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum EvalReason {
    /// Flag absent from runtime snapshot.
    CodeDefault,
    /// Master kill switch is active.
    Killed,
    /// Matched a client-specific sub-rule.
    ClientRule,
    /// Matched a client override value.
    ClientOverride,
    /// Matched a global targeting rule.
    GlobalRule,
    /// Fell through to stored global default.
    GlobalDefault,
    /// Stored value had an invalid type or unknown enum variant; fell back safely to code default.
    FallbackError,
}

impl EvalReason {
    /// Contract reason name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CodeDefault => "CODE_DEFAULT",
            Self::Killed => "KILLED",
            Self::ClientRule => "CLIENT_RULE",
            Self::ClientOverride => "CLIENT_OVERRIDE",
            Self::GlobalRule => "GLOBAL_RULE",
            Self::GlobalDefault => "GLOBAL_DEFAULT",
            Self::FallbackError => "FALLBACK_ERROR",
        }
    }
}

/// Supported targeting clause operators (7 total).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClauseOp {
    /// Exact match against any listed value.
    Eq,
    /// Does not match any listed value.
    Neq,
    /// Exact match against any listed value.
    In,
    /// Does not match any listed value.
    NotIn,
    /// Starts with any non-empty listed prefix.
    Prefix,
    /// Semantic version `>= values[0]`.
    SemverGte,
    /// Semantic version `< values[0]`.
    SemverLt,
}

/// Explicit evaluation input derived from [`Context`] plus optional roles and custom attributes.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalContext {
    /// Client id or identifier.
    #[serde(default)]
    pub client: String,
    /// Optional principal id.
    #[serde(default)]
    pub principal: String,
    /// Optional principal kind (`USER`, `SERVICE`, `FIELD_WORKER`).
    #[serde(default)]
    pub principal_kind: String,
    /// Optional tier (`ANCHOR`, `PARTNER`, `CLIENT`).
    #[serde(default)]
    pub tier: String,
    /// Optional roles for `"role"` targeting clauses.
    #[serde(default)]
    pub roles: Vec<String>,
    /// Optional custom `attr.<key>` values.
    #[serde(default)]
    pub attrs: BTreeMap<String, String>,
}

impl EvalContext {
    /// Derives an [`EvalContext`] from a framework [`Context`].
    pub fn from_context(cx: &Context) -> Self {
        Self {
            client: cx.client().as_str().to_owned(),
            principal: cx
                .principal()
                .map_or_else(String::new, |p| p.as_str().to_owned()),
            principal_kind: cx
                .principal_kind()
                .map_or_else(String::new, |k| k.as_str().to_owned()),
            tier: cx.tier().unwrap_or("").to_owned(),
            roles: Vec::new(),
            attrs: BTreeMap::new(),
        }
    }

    /// Attaches roles.
    pub fn with_roles(mut self, roles: Vec<String>) -> Self {
        self.roles = roles;
        self
    }

    /// Attaches one custom `attr.<key>` value.
    pub fn with_attr(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.attrs.insert(key.into(), value.into());
        self
    }
}

/// One targeting clause matching an attribute with an operator and non-empty values.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Clause {
    /// Attribute name (`client`, `principal`, `principalKind`, `tier`, `role`, or `attr.<name>`).
    pub attribute: String,
    /// Operator.
    pub op: ClauseOp,
    /// Candidate values.
    #[serde(default)]
    pub values: Vec<String>,
}

/// Percentage rollout bucketing spec on a rule.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rollout {
    /// Rollout percentage (`0..=100`).
    pub percent: i32,
    /// Bucket attribute (`"client"`, `"principal"`, or `"attr.<key>"`; empty defaults to `"client"`).
    #[serde(default)]
    pub bucket_by: String,
}

/// Ordered targeting rule (clauses ANDed, optional percentage rollout).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Rule {
    /// Stable rule id.
    pub id: String,
    /// Clauses (all must match).
    #[serde(default)]
    pub clauses: Vec<Clause>,
    /// Optional deterministic percentage rollout.
    #[serde(default)]
    pub rollout: Option<Rollout>,
    /// Value served when this rule matches (raw JSON validated against [`FlagDefinition`]).
    pub value: Value,
}

/// Per-client override state.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClientOverride {
    /// Optional human-readable client identifier alias (in addition to canonical `clt_*` map key).
    #[serde(default)]
    pub client_identifier: String,
    /// Operator lock preventing client admins from modifying this override.
    #[serde(default)]
    pub locked: bool,
    /// Optional client-level override value.
    #[serde(default)]
    pub value: Option<Value>,
    /// Ordered client-specific sub-rules (evaluated before `value`).
    #[serde(default)]
    pub sub_rules: Vec<Rule>,
}

/// Runtime state of one flag inside a [`Snapshot`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlagState {
    /// Flag key.
    pub key: String,
    /// Declared value type.
    pub value_type: ValueType,
    /// Master kill switch.
    #[serde(default)]
    pub killed: bool,
    /// Stored global default value.
    #[serde(default)]
    pub default_value: Option<Value>,
    /// Rollout hash salt.
    #[serde(default)]
    pub salt: String,
    /// Global ordered targeting rules.
    #[serde(default)]
    pub rules: Vec<Rule>,
    /// Per-client overrides keyed by canonical client id.
    #[serde(default)]
    pub client_overrides: BTreeMap<String, ClientOverride>,
}

/// Immutable revisioned snapshot of all runtime flag states for an application.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Snapshot {
    /// Application code.
    #[serde(default)]
    pub application: String,
    /// Monotonic revision token.
    #[serde(default)]
    pub revision: String,
    /// Flag states.
    #[serde(default)]
    pub flags: Vec<FlagState>,
}

/// Evaluation outcome carrying value, reason, and optional matched rule id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EvalResult {
    /// Evaluated flag value.
    pub value: FlagValue,
    /// Step that decided the value.
    pub reason: EvalReason,
    /// Matched rule id (`""` unless `ClientRule` or `GlobalRule`).
    pub rule_id: String,
}

/// Pre-indexed snapshot for O(1) hot-path lookups by flag key and client id/alias.
#[derive(Debug, Clone, Default)]
pub struct IndexedSnapshot {
    revision: String,
    by_key: HashMap<String, IndexedFlag>,
}

#[derive(Debug, Clone)]
struct IndexedFlag {
    state: FlagState,
    clients: HashMap<String, usize>,
    overrides_vec: Vec<ClientOverride>,
}

impl IndexedSnapshot {
    /// Builds an indexed snapshot from a raw [`Snapshot`].
    pub fn from_snapshot(snap: Snapshot) -> Self {
        let mut by_key = HashMap::with_capacity(snap.flags.len());
        for st in snap.flags {
            let mut clients = HashMap::with_capacity(st.client_overrides.len() * 2);
            let mut overrides_vec = Vec::with_capacity(st.client_overrides.len());
            for (cid, ov) in &st.client_overrides {
                let idx = overrides_vec.len();
                overrides_vec.push(ov.clone());
                clients.insert(cid.clone(), idx);
                if !ov.client_identifier.is_empty() && ov.client_identifier != *cid {
                    clients.entry(ov.client_identifier.clone()).or_insert(idx);
                }
            }
            by_key.insert(
                st.key.clone(),
                IndexedFlag {
                    state: st,
                    clients,
                    overrides_vec,
                },
            );
        }
        Self {
            revision: snap.revision,
            by_key,
        }
    }

    /// Snapshot revision string.
    pub fn revision(&self) -> &str {
        &self.revision
    }

    /// Returns the raw [`FlagState`] for `key` if present in this snapshot.
    #[must_use]
    pub fn flag_state(&self, key: &str) -> Option<&FlagState> {
        self.by_key.get(key).map(|f| &f.state)
    }

    /// Evaluates `def` against this indexed snapshot and `ctx`.
    pub fn evaluate(&self, def: &FlagDefinition, ctx: &EvalContext) -> EvalResult {
        let Some(indexed) = self.by_key.get(&def.key) else {
            return EvalResult {
                value: def.default_value.clone(),
                reason: EvalReason::CodeDefault,
                rule_id: String::new(),
            };
        };
        eval_indexed(def, indexed, ctx)
    }

    /// Evaluates every flag marked `expose_to_client = true`, returning `key -> JSON value`.
    pub fn evaluate_client_exposed(
        &self,
        defs: &[FlagDefinition],
        ctx: &EvalContext,
    ) -> BTreeMap<String, Value> {
        let mut out = BTreeMap::new();
        for def in defs {
            if def.expose_to_client {
                let res = self.evaluate(def, ctx);
                out.insert(def.key.clone(), res.value.to_json());
            }
        }
        out
    }
}

/// Evaluates `def` against a single optional [`FlagState`] and [`EvalContext`].
pub fn evaluate_state(
    def: &FlagDefinition,
    state: Option<&FlagState>,
    ctx: &EvalContext,
) -> EvalResult {
    let Some(st) = state else {
        return EvalResult {
            value: def.default_value.clone(),
            reason: EvalReason::CodeDefault,
            rule_id: String::new(),
        };
    };
    let snap = IndexedSnapshot::from_snapshot(Snapshot {
        application: String::new(),
        revision: String::new(),
        flags: vec![st.clone()],
    });
    snap.evaluate(def, ctx)
}

fn eval_indexed(def: &FlagDefinition, f: &IndexedFlag, ctx: &EvalContext) -> EvalResult {
    let st = &f.state;

    // Step 1: master kill switch always wins.
    if st.killed {
        return EvalResult {
            value: def.off_value(),
            reason: EvalReason::Killed,
            rule_id: String::new(),
        };
    }

    // Step 2: per-client override (canonical id or clientIdentifier alias).
    if !ctx.client.is_empty()
        && let Some(&idx) = f.clients.get(&ctx.client)
    {
        let ov = &f.overrides_vec[idx];
        for r in &ov.sub_rules {
            if match_rule(r, &st.salt, &def.key, ctx) {
                return checked_result(def, &r.value, EvalReason::ClientRule, &r.id);
            }
        }
        if let Some(val) = &ov.value
            && !val.is_null()
        {
            return checked_result(def, val, EvalReason::ClientOverride, "");
        }
    }

    // Step 3: global ordered rules.
    for r in &st.rules {
        if match_rule(r, &st.salt, &def.key, ctx) {
            return checked_result(def, &r.value, EvalReason::GlobalRule, &r.id);
        }
    }

    // Step 4: stored global default, else code default.
    if let Some(val) = &st.default_value
        && !val.is_null()
    {
        return checked_result(def, val, EvalReason::GlobalDefault, "");
    }
    EvalResult {
        value: def.default_value.clone(),
        reason: EvalReason::CodeDefault,
        rule_id: String::new(),
    }
}

fn checked_result(
    def: &FlagDefinition,
    raw: &Value,
    reason: EvalReason,
    rule_id: &str,
) -> EvalResult {
    match def.validate_json_value(raw) {
        Some(value) => EvalResult {
            value,
            reason,
            rule_id: rule_id.to_owned(),
        },
        None => EvalResult {
            value: def.default_value.clone(),
            reason: EvalReason::FallbackError,
            rule_id: String::new(),
        },
    }
}

fn match_rule(rule: &Rule, salt: &str, flag_key: &str, ctx: &EvalContext) -> bool {
    for clause in &rule.clauses {
        if !match_clause(clause, ctx) {
            return false;
        }
    }
    if let Some(rollout) = &rule.rollout {
        return match_rollout(rollout, salt, flag_key, ctx);
    }
    true
}

fn match_clause(c: &Clause, ctx: &EvalContext) -> bool {
    if c.values.is_empty() {
        return false;
    }
    if c.attribute == "role" {
        return match_role_clause(c.op, &c.values, &ctx.roles);
    }
    let Some(val) = lookup_single_attr(&c.attribute, ctx) else {
        return false;
    };
    if val.is_empty() {
        return false;
    }
    match c.op {
        ClauseOp::Eq | ClauseOp::In => c.values.iter().any(|v| v == val),
        ClauseOp::Neq | ClauseOp::NotIn => !c.values.iter().any(|v| v == val),
        ClauseOp::Prefix => c.values.iter().any(|p| !p.is_empty() && val.starts_with(p)),
        ClauseOp::SemverGte => match (parse_semver(val), parse_semver(&c.values[0])) {
            (Some(a), Some(b)) => compare_semver(&a, &b).is_ge(),
            _ => false,
        },
        ClauseOp::SemverLt => match (parse_semver(val), parse_semver(&c.values[0])) {
            (Some(a), Some(b)) => compare_semver(&a, &b).is_lt(),
            _ => false,
        },
    }
}

fn match_role_clause(op: ClauseOp, values: &[String], roles: &[String]) -> bool {
    if roles.is_empty() {
        return false;
    }
    match op {
        ClauseOp::Eq | ClauseOp::In => roles.iter().any(|r| values.iter().any(|v| v == r)),
        ClauseOp::Neq | ClauseOp::NotIn => !roles.iter().any(|r| values.iter().any(|v| v == r)),
        ClauseOp::Prefix => roles
            .iter()
            .any(|r| values.iter().any(|p| !p.is_empty() && r.starts_with(p))),
        ClauseOp::SemverGte | ClauseOp::SemverLt => false,
    }
}

fn lookup_single_attr<'a>(attr: &str, ctx: &'a EvalContext) -> Option<&'a str> {
    match attr {
        "client" => Some(ctx.client.as_str()),
        "principal" => Some(ctx.principal.as_str()),
        "principalKind" => Some(ctx.principal_kind.as_str()),
        "tier" => Some(ctx.tier.as_str()),
        other => other
            .strip_prefix("attr.")
            .and_then(|k| ctx.attrs.get(k).map(String::as_str)),
    }
}

/// Deterministic rollout bucket `0..100` using SHA-256 big-endian `u64 % 100`.
pub fn rollout_bucket(salt: &str, flag_key: &str, bucket_val: &str) -> i32 {
    let mut hasher = Sha256::new();
    hasher.update(salt.as_bytes());
    hasher.update(b":");
    hasher.update(flag_key.as_bytes());
    hasher.update(b":");
    hasher.update(bucket_val.as_bytes());
    let digest = hasher.finalize();
    let head = u64::from_be_bytes([
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7],
    ]);
    (head % 100) as i32
}

fn match_rollout(r: &Rollout, salt: &str, flag_key: &str, ctx: &EvalContext) -> bool {
    if r.percent <= 0 {
        return false;
    }
    if r.percent >= 100 {
        return true;
    }
    let by = if r.bucket_by.is_empty() {
        "client"
    } else {
        r.bucket_by.as_str()
    };
    let bucket_val = match by {
        "client" => ctx.client.as_str(),
        "principal" => ctx.principal.as_str(),
        other => other
            .strip_prefix("attr.")
            .and_then(|k| ctx.attrs.get(k).map(String::as_str))
            .unwrap_or(""),
    };
    if bucket_val.is_empty() {
        return false;
    }
    rollout_bucket(salt, flag_key, bucket_val) < r.percent
}

struct Semver {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<String>,
}

fn parse_semver(raw: &str) -> Option<Semver> {
    let s = raw.strip_prefix('v').unwrap_or(raw);
    let s = match s.find('+') {
        Some(idx) => &s[..idx],
        None => s,
    };
    let (core, pre) = match s.find('-') {
        Some(idx) => {
            let pre_part = &s[idx + 1..];
            if pre_part.is_empty() {
                return None;
            }
            let ids: Vec<String> = pre_part.split('.').map(ToOwned::to_owned).collect();
            if ids.iter().any(String::is_empty) {
                return None;
            }
            (&s[..idx], ids)
        }
        None => (s, Vec::new()),
    };
    let mut parts = core.split('.');
    let major = parse_semver_num(parts.next()?)?;
    let minor = parse_semver_num(parts.next()?)?;
    let patch = parse_semver_num(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some(Semver {
        major,
        minor,
        patch,
        pre,
    })
}

fn parse_semver_num(s: &str) -> Option<u64> {
    if s.is_empty() || (s.len() > 1 && s.starts_with('0')) {
        return None;
    }
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u64>().ok()
}

fn compare_semver(a: &Semver, b: &Semver) -> Ordering {
    a.major
        .cmp(&b.major)
        .then_with(|| a.minor.cmp(&b.minor))
        .then_with(|| a.patch.cmp(&b.patch))
        .then_with(|| match (a.pre.is_empty(), b.pre.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => {
                for (ap, bp) in a.pre.iter().zip(b.pre.iter()) {
                    if ap == bp {
                        continue;
                    }
                    let ord = match (parse_semver_num(ap), parse_semver_num(bp)) {
                        (Some(an), Some(bn)) => an.cmp(&bn),
                        (Some(_), None) => Ordering::Less,
                        (None, Some(_)) => Ordering::Greater,
                        (None, None) => ap.cmp(bp),
                    };
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
                a.pre.len().cmp(&b.pre.len())
            }
        })
}
