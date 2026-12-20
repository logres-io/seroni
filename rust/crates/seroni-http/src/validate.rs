//! Request validation rules as data (HTTP contract section 7, OpenAPI contract section 5.4).
//!
//! Every rule both checks a runtime value (collecting all violations without echoing offending
//! inputs) and exposes a [`Constraint`] value that the OpenAPI 3.1 emitter turns into JSON Schema
//! keywords (`minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `minItems`, `maxItems`,
//! `enum`).

use std::any::{Any, TypeId, type_name};
use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;

use http::HeaderMap;
use regex::Regex;
use serde::de::DeserializeOwned;

use crate::error::HttpError;
use crate::json::decode_json;

/// One validation failure on a request body: field path, machine code, and caller-safe message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FieldError {
    /// Dot/index path (`name`, `line.sku`, `lines[2].quantity`).
    pub field: String,
    /// Stable rule code (`NOT_BLANK`, `TOO_LONG`, `PATTERN`, `OUT_OF_RANGE`, ...).
    pub code: String,
    /// Caller-safe explanation (never echoes the offending value).
    pub message: String,
}

/// One violation relative to the value being checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Violation {
    /// Relative sub-path (`""` for the value itself, `"[2]"`, `"sku"`).
    pub path: String,
    /// Machine code.
    pub code: String,
    /// Caller-safe message.
    pub message: String,
}

/// Collects violations produced by [`Rule`] checks.
#[derive(Debug, Default, Clone)]
pub struct Violations {
    entries: Vec<Violation>,
}

impl Violations {
    /// Creates an empty collector.
    pub const fn new() -> Self {
        Self {
            entries: Vec::new(),
        }
    }

    /// Records a violation on the value itself.
    pub fn add(&mut self, code: impl Into<String>, message: impl Into<String>) {
        self.entries.push(Violation {
            path: String::new(),
            code: code.into(),
            message: message.into(),
        });
    }

    /// Records a violation at a relative sub-path.
    pub fn add_at(
        &mut self,
        path: impl Into<String>,
        code: impl Into<String>,
        message: impl Into<String>,
    ) {
        self.entries.push(Violation {
            path: path.into(),
            code: code.into(),
            message: message.into(),
        });
    }

    /// Returns recorded violations in discovery order.
    pub fn entries(&self) -> &[Violation] {
        &self.entries
    }

    /// Reports whether no violations were recorded.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Joins two validation paths (`a` + `b` -> `a.b`, `a` + `[1]` -> `a[1]`).
pub fn join_path(parent: &str, child: &str) -> String {
    if parent.is_empty() {
        return child.to_owned();
    }
    if child.is_empty() {
        return parent.to_owned();
    }
    if child.starts_with('[') {
        return format!("{parent}{child}");
    }
    format!("{parent}.{child}")
}

/// One allowed literal value for [`Constraint::OneOf`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OneOfValue {
    /// String or enum literal.
    String(String),
    /// Boolean literal.
    Bool(bool),
    /// Integer literal as decimal text.
    Int(String),
}

impl From<&str> for OneOfValue {
    fn from(value: &str) -> Self {
        Self::String(value.to_owned())
    }
}

impl From<String> for OneOfValue {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<bool> for OneOfValue {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<i32> for OneOfValue {
    fn from(value: i32) -> Self {
        Self::Int(value.to_string())
    }
}

impl From<i64> for OneOfValue {
    fn from(value: i64) -> Self {
        Self::Int(value.to_string())
    }
}

/// Declarative constraint metadata emitted into OpenAPI schemas.
#[derive(Debug, Clone)]
pub enum Constraint {
    /// Custom rule: documents nothing in OpenAPI.
    None,
    /// `notNull`: required-ness comes from the type.
    NotNull,
    /// `notBlank`: `minLength: 1` and `pattern: "\S"` (unless an explicit pattern is present).
    NotBlank,
    /// `minLength`.
    MinLength(usize),
    /// `maxLength`.
    MaxLength(usize),
    /// Whole-string `pattern` regex (wrapped as `^(?:...)$` in OpenAPI).
    Pattern(String),
    /// Numeric inclusive range (`minimum`, `maximum` as JSON number text).
    Range {
        /// Inclusive lower bound text.
        min: String,
        /// Inclusive upper bound text.
        max: String,
    },
    /// Collection size bounds (`minItems`, `maxItems`).
    Size {
        /// Inclusive minimum items.
        min: usize,
        /// Inclusive maximum items.
        max: usize,
    },
    /// Closed set of allowed values (`enum`).
    OneOf(Vec<OneOfValue>),
    /// Constraint applied to each element of a collection.
    Each(Box<Constraint>),
    /// Nested validator on a struct/object field.
    Valid(DescribedValidator),
}

/// A field's described constraints (used by the OpenAPI emitter).
#[derive(Debug, Clone)]
pub struct FieldConstraints {
    /// JSON property name.
    pub name: String,
    /// Constraints attached to this property in declaration order.
    pub constraints: Vec<Constraint>,
}

/// Type-erased description of a [`Validator`] for OpenAPI emission.
///
/// Declared with [`OperationBuilder::body`](crate::OperationBuilder::body), the description also
/// carries the validator's run-time check, so [`Router::operation`](crate::router::Router::operation)
/// can run it before the handler.
#[derive(Clone)]
pub struct DescribedValidator {
    /// `TypeId` of the validated body type.
    pub type_id: TypeId,
    /// Type name for diagnostics.
    pub type_name: String,
    /// Field constraint specs.
    pub fields: Arc<Vec<FieldConstraints>>,
    /// The [`Validator<T>`] this description came from, kept type-erased so
    /// [`OperationBuilder::body`](crate::OperationBuilder::body), which knows `T`, can build the
    /// run-time check that [`Router::operation`](crate::router::Router::operation) applies.
    pub(crate) source: Arc<dyn Any + Send + Sync>,
    /// Run-time check over a raw request body, set by [`OperationBuilder::body`](crate::OperationBuilder::body).
    pub(crate) check: Option<BodyCheck>,
}

impl fmt::Debug for DescribedValidator {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DescribedValidator")
            .field("type_id", &self.type_id)
            .field("type_name", &self.type_name)
            .field("fields", &self.fields)
            .field("enforced", &self.check.is_some())
            .finish()
    }
}

/// Erased run-time check of a request body: decodes it the way `Request::json` does, then runs the
/// validator, failing with exactly the error [`Validator::check`] gives.
pub(crate) type BodyCheck = Arc<dyn Fn(&HeaderMap, &[u8]) -> Result<(), HttpError> + Send + Sync>;

impl DescribedValidator {
    /// Returns this description with the run-time check for body type `T` attached. Does nothing
    /// when the description did not come from a `Validator<T>`.
    pub(crate) fn enforced<T>(mut self) -> Self
    where
        T: DeserializeOwned + Send + Sync + 'static,
    {
        if let Some(v) = self.source.downcast_ref::<Validator<T>>() {
            self.check = Some(v.body_check());
        }
        self
    }
}

type RuleCheck<V> = Arc<dyn Fn(&V, &mut Violations) + Send + Sync>;

/// Runtime validation rule over a reference to `V` that also describes itself as a [`Constraint`].
pub struct Rule<V: ?Sized> {
    check: RuleCheck<V>,
    constraint: Constraint,
}

impl<V: ?Sized> Clone for Rule<V> {
    fn clone(&self) -> Self {
        Self {
            check: Arc::clone(&self.check),
            constraint: self.constraint.clone(),
        }
    }
}

impl<V: ?Sized> Rule<V> {
    /// Builds a custom rule with a check function and constraint metadata.
    pub fn new(
        constraint: Constraint,
        check: impl Fn(&V, &mut Violations) + Send + Sync + 'static,
    ) -> Self {
        Self {
            check: Arc::new(check),
            constraint,
        }
    }

    /// Runs this rule against `value`.
    pub fn check(&self, value: &V, out: &mut Violations) {
        (self.check)(value, out);
    }

    /// Returns the OpenAPI constraint description.
    pub const fn describe(&self) -> &Constraint {
        &self.constraint
    }
}

/// UTF-16 code unit count (matches Java's `String.length` and JSON Schema / ECMA-262).
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Requires a string to contain at least one non-whitespace character.
pub fn not_blank() -> Rule<str> {
    Rule::new(Constraint::NotBlank, |v: &str, out| {
        if !v.chars().any(|c| !c.is_whitespace()) {
            out.add("NOT_BLANK", "must not be blank");
        }
    })
}

/// Requires at least `min` UTF-16 code units.
pub fn min_length(min: usize) -> Rule<str> {
    Rule::new(Constraint::MinLength(min), move |v: &str, out| {
        if utf16_len(v) < min {
            out.add("TOO_SHORT", format!("must be at least {min} characters"));
        }
    })
}

/// Requires at most `max` UTF-16 code units (not bytes, not code points: "😀" counts 2); `max` itself is allowed.
pub fn max_length(max: usize) -> Rule<str> {
    Rule::new(Constraint::MaxLength(max), move |v: &str, out| {
        if utf16_len(v) > max {
            out.add("TOO_LONG", format!("must be at most {max} characters"));
        }
    })
}

/// Requires the entire string to match `regex` (`^(?:...)$`).
pub fn pattern(regex: &str) -> Rule<str> {
    let anchored = format!("^(?:{regex})$");
    let compiled = Regex::new(&anchored).ok();
    let raw = regex.to_owned();
    Rule::new(Constraint::Pattern(raw), move |v: &str, out| {
        if let Some(re) = &compiled {
            if !re.is_match(v) {
                out.add("PATTERN", "does not match the required pattern");
            }
        } else {
            out.add("PATTERN", "invalid validation pattern");
        }
    })
}

/// Inclusive range check on `i32`.
pub fn range_i32(min: i32, max: i32) -> Rule<i32> {
    Rule::new(
        Constraint::Range {
            min: min.to_string(),
            max: max.to_string(),
        },
        move |&v: &i32, out| {
            if v < min || v > max {
                out.add("OUT_OF_RANGE", format!("must be between {min} and {max}"));
            }
        },
    )
}

/// Inclusive range check on `i64`.
pub fn range_i64(min: i64, max: i64) -> Rule<i64> {
    Rule::new(
        Constraint::Range {
            min: min.to_string(),
            max: max.to_string(),
        },
        move |&v: &i64, out| {
            if v < min || v > max {
                out.add("OUT_OF_RANGE", format!("must be between {min} and {max}"));
            }
        },
    )
}

/// Inclusive range check on `f64` with explicit JSON number formatting for OpenAPI parity.
pub fn range_f64(min: f64, max: f64) -> Rule<f64> {
    Rule::new(
        Constraint::Range {
            min: format_f64(min),
            max: format_f64(max),
        },
        move |&v: &f64, out| {
            if v.is_nan() || v < min || v > max {
                out.add("OUT_OF_RANGE", format!("must be between {min} and {max}"));
            }
        },
    )
}

fn format_f64(v: f64) -> String {
    let s = v.to_string();
    if !s.contains('.') && !s.contains('e') && !s.contains('E') {
        format!("{s}.0")
    } else {
        s
    }
}

/// Collection length bounds (`min..=max`).
pub fn size<T: 'static>(min: usize, max: usize) -> Rule<Vec<T>> {
    Rule::new(Constraint::Size { min, max }, move |v: &Vec<T>, out| {
        if v.len() < min || v.len() > max {
            out.add(
                "SIZE",
                format!("must contain between {min} and {max} items"),
            );
        }
    })
}

/// String value must be one of the allowed literals.
pub fn one_of_str(allowed: &[&str]) -> Rule<str> {
    let owned: Vec<String> = allowed.iter().map(|s| (*s).to_owned()).collect();
    let values: Vec<OneOfValue> = owned.iter().cloned().map(OneOfValue::String).collect();
    Rule::new(Constraint::OneOf(values), move |v: &str, out| {
        if !owned.iter().any(|a| a == v) {
            out.add("ONE_OF", "must be one of the allowed values");
        }
    })
}

/// Applies a string rule to each element of a `Vec<String>`.
pub fn each_str(element: Rule<str>) -> Rule<Vec<String>> {
    let constraint = Constraint::Each(Box::new(element.describe().clone()));
    Rule::new(constraint, move |items: &Vec<String>, out| {
        for (i, item) in items.iter().enumerate() {
            let mut sub = Violations::new();
            element.check(item.as_str(), &mut sub);
            for v in sub.entries() {
                out.add_at(
                    join_path(&format!("[{i}]"), &v.path),
                    v.code.clone(),
                    v.message.clone(),
                );
            }
        }
    })
}

/// Applies a nested [`Validator`] to a struct field.
pub fn nested<T: 'static>(validator: Validator<T>) -> Rule<T> {
    let constraint = Constraint::Valid(validator.describe());
    Rule::new(constraint, move |v: &T, out| {
        for err in validator.validate(v) {
            out.add_at(err.field, err.code, err.message);
        }
    })
}

/// Applies a nested [`Validator`] to each element of a `Vec<T>`.
pub fn each_valid<T: 'static>(validator: Validator<T>) -> Rule<Vec<T>> {
    let constraint = Constraint::Each(Box::new(Constraint::Valid(validator.describe())));
    Rule::new(constraint, move |items: &Vec<T>, out| {
        for (i, item) in items.iter().enumerate() {
            for err in validator.validate(item) {
                out.add_at(
                    join_path(&format!("[{i}]"), &err.field),
                    err.code,
                    err.message,
                );
            }
        }
    })
}

/// Custom rule that validates at runtime and documents nothing in OpenAPI.
pub fn custom<V: ?Sized + 'static>(
    check: impl Fn(&V, &mut Violations) + Send + Sync + 'static,
) -> Rule<V> {
    Rule::new(Constraint::None, check)
}

/// Marker rule (`notNull`) — required-ness is already captured by non-`Option` types in Rust.
pub fn not_null<V: ?Sized + 'static>() -> Rule<V> {
    Rule::new(Constraint::NotNull, |_, _| {})
}

type FieldCheck<T> = Arc<dyn Fn(&T, &mut Vec<FieldError>) + Send + Sync>;

/// Compiled validator for a request body type `T`.
pub struct Validator<T: 'static> {
    type_name: String,
    checks: Arc<Vec<FieldCheck<T>>>,
    fields: Arc<Vec<FieldConstraints>>,
}

impl<T: 'static> Clone for Validator<T> {
    fn clone(&self) -> Self {
        Self {
            type_name: self.type_name.clone(),
            checks: Arc::clone(&self.checks),
            fields: Arc::clone(&self.fields),
        }
    }
}

impl<T: 'static> Validator<T> {
    /// Starts building a validator for `T`.
    pub fn builder() -> ValidatorBuilder<T> {
        let full = type_name::<T>();
        let short = full.rsplit("::").next().unwrap_or(full).to_owned();
        ValidatorBuilder {
            type_name: short,
            checks: Vec::new(),
            fields: Vec::new(),
        }
    }

    /// Returns a no-op validator (validates nothing, documents no extra constraints).
    pub fn empty() -> Self {
        Self::builder().build()
    }

    /// Runs all field rules against `value`, returning every violation in declaration order.
    pub fn validate(&self, value: &T) -> Vec<FieldError> {
        let mut errors = Vec::new();
        for check in self.checks.iter() {
            check(value, &mut errors);
        }
        errors
    }

    /// Validates `value` and returns a `400 VALIDATION` [`HttpError`] with field details on failure.
    pub fn check(&self, value: &T) -> Result<(), HttpError> {
        let errors = self.validate(value);
        if errors.is_empty() {
            return Ok(());
        }
        let mut details = Vec::with_capacity(errors.len());
        let mut seen: BTreeMap<String, String> = BTreeMap::new();
        for e in errors {
            seen.entry(e.field.clone()).or_insert_with(|| {
                let detail = format!("{}: {}", e.code, e.message);
                details.push((e.field, detail.clone()));
                detail
            });
        }
        Err(HttpError::validation("request is invalid").with_details(details))
    }

    /// Returns the type-erased constraint description for the OpenAPI emitter.
    pub fn describe(&self) -> DescribedValidator {
        DescribedValidator {
            type_id: TypeId::of::<T>(),
            type_name: self.type_name.clone(),
            fields: Arc::clone(&self.fields),
            source: Arc::new(self.clone()),
            check: None,
        }
    }

    /// Builds the run-time body check for this validator (the body type `T` is deserialized with
    /// the strict rules of [`decode_json`]).
    pub(crate) fn body_check(&self) -> BodyCheck
    where
        T: DeserializeOwned + Send + Sync,
    {
        let validator = self.clone();
        Arc::new(move |headers, body| {
            let value: T = decode_json(headers, body)?;
            validator.check(&value)
        })
    }
}

/// Builder for [`Validator<T>`].
pub struct ValidatorBuilder<T: 'static> {
    type_name: String,
    checks: Vec<FieldCheck<T>>,
    fields: Vec<FieldConstraints>,
}

impl<T: 'static> ValidatorBuilder<T> {
    /// Registers rules for a required string field.
    pub fn string_field(
        mut self,
        name: impl Into<String>,
        getter: impl Fn(&T) -> &str + Send + Sync + 'static,
        rules: Vec<Rule<str>>,
    ) -> Self {
        let name = name.into();
        let constraints = rules.iter().map(|r| r.describe().clone()).collect();
        self.fields.push(FieldConstraints {
            name: name.clone(),
            constraints,
        });
        self.checks.push(Arc::new(move |value, errors| {
            let v = getter(value);
            for rule in &rules {
                let mut out = Violations::new();
                rule.check(v, &mut out);
                for viol in out.entries() {
                    errors.push(FieldError {
                        field: join_path(&name, &viol.path),
                        code: viol.code.clone(),
                        message: viol.message.clone(),
                    });
                }
            }
        }));
        self
    }

    /// Registers rules for an optional string field (rules run only when `Some`).
    pub fn opt_string_field(
        mut self,
        name: impl Into<String>,
        getter: impl Fn(&T) -> Option<&str> + Send + Sync + 'static,
        rules: Vec<Rule<str>>,
    ) -> Self {
        let name = name.into();
        let constraints = rules.iter().map(|r| r.describe().clone()).collect();
        self.fields.push(FieldConstraints {
            name: name.clone(),
            constraints,
        });
        self.checks.push(Arc::new(move |value, errors| {
            let Some(v) = getter(value) else {
                return;
            };
            for rule in &rules {
                let mut out = Violations::new();
                rule.check(v, &mut out);
                for viol in out.entries() {
                    errors.push(FieldError {
                        field: join_path(&name, &viol.path),
                        code: viol.code.clone(),
                        message: viol.message.clone(),
                    });
                }
            }
        }));
        self
    }

    /// Registers rules for any non-optional field `V`.
    pub fn field<V: 'static>(
        mut self,
        name: impl Into<String>,
        getter: impl Fn(&T) -> &V + Send + Sync + 'static,
        rules: Vec<Rule<V>>,
    ) -> Self {
        let name = name.into();
        let constraints = rules.iter().map(|r| r.describe().clone()).collect();
        self.fields.push(FieldConstraints {
            name: name.clone(),
            constraints,
        });
        self.checks.push(Arc::new(move |value, errors| {
            let v = getter(value);
            for rule in &rules {
                let mut out = Violations::new();
                rule.check(v, &mut out);
                for viol in out.entries() {
                    errors.push(FieldError {
                        field: join_path(&name, &viol.path),
                        code: viol.code.clone(),
                        message: viol.message.clone(),
                    });
                }
            }
        }));
        self
    }

    /// Registers rules for any optional field `Option<V>` (rules run only when `Some`).
    pub fn opt_field<V: 'static>(
        mut self,
        name: impl Into<String>,
        getter: impl Fn(&T) -> Option<&V> + Send + Sync + 'static,
        rules: Vec<Rule<V>>,
    ) -> Self {
        let name = name.into();
        let constraints = rules.iter().map(|r| r.describe().clone()).collect();
        self.fields.push(FieldConstraints {
            name: name.clone(),
            constraints,
        });
        self.checks.push(Arc::new(move |value, errors| {
            let Some(v) = getter(value) else {
                return;
            };
            for rule in &rules {
                let mut out = Violations::new();
                rule.check(v, &mut out);
                for viol in out.entries() {
                    errors.push(FieldError {
                        field: join_path(&name, &viol.path),
                        code: viol.code.clone(),
                        message: viol.message.clone(),
                    });
                }
            }
        }));
        self
    }

    /// Finalizes the [`Validator`].
    pub fn build(self) -> Validator<T> {
        Validator {
            type_name: self.type_name,
            checks: Arc::new(self.checks),
            fields: Arc::new(self.fields),
        }
    }
}

#[cfg(test)]
mod length_tests {
    use super::{Violations, max_length};

    #[test]
    fn length_counts_utf16_code_units_and_includes_the_bound() {
        // "😀" is outside the BMP: two UTF-16 code units (one char, four bytes).
        let rule = max_length(2);
        let refused = |s: &str| {
            let mut v = Violations::new();
            rule.check(s, &mut v);
            !v.is_empty()
        };
        assert!(!refused("😀"));
        assert!(!refused("ab"));
        assert!(refused("😀a"));
    }
}
