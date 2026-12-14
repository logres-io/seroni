//! Protected field declarations (`docs/contracts/data-protection.md` §3).

use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::sync::{Arc, OnceLock};

use regex::Regex;

/// Maximum length of a protected field label (`docs/contracts/data-protection.md` §3).
pub const MAX_LABEL_LENGTH: usize = 100;

fn label_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "static regex is valid")]
        Regex::new(r"^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$").expect("valid field label regex")
    })
}

/// Reports whether `label` satisfies `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$` and is at most
/// [`MAX_LABEL_LENGTH`] bytes.
#[must_use]
pub fn is_valid_label(label: &str) -> bool {
    label.len() <= MAX_LABEL_LENGTH && label_re().is_match(label)
}

type NormaliseFn = Box<dyn Fn(&str) -> String + Send + Sync>;

struct FieldSpec {
    label: String,
    normalise: Option<NormaliseFn>,
}

/// Declaration of a protected field (`docs/contracts/data-protection.md` §3).
///
/// The label is bound into every ciphertext and derived field key, so it must never change once
/// data has been sealed under it. Register every field on [`crate::ProtectorBuilder`] before use;
/// malformed or duplicate labels are reported together at startup.
#[derive(Clone)]
pub struct ProtectedField(Arc<FieldSpec>);

impl ProtectedField {
    /// Declares a protected field with the given label (e.g. `"customer.identity-number"`).
    ///
    /// Labels are validated at protector build time so all startup problems are reported together.
    #[must_use]
    pub fn new(label: impl Into<String>) -> Self {
        Self(Arc::new(FieldSpec {
            label: label.into(),
            normalise: None,
        }))
    }

    /// Attaches a normalisation function applied before computing blind index values
    /// ([`crate::Protector::index`] and [`crate::Protector::search_values`]).
    ///
    /// Sealing never applies normalisation: opening returns the exact plaintext that was sealed.
    #[must_use]
    pub fn with_normalise(
        self,
        normalise: impl Fn(&str) -> String + Send + Sync + 'static,
    ) -> Self {
        Self(Arc::new(FieldSpec {
            label: self.0.label.clone(),
            normalise: Some(Box::new(normalise)),
        }))
    }

    /// Returns the field's label.
    #[must_use]
    pub fn label(&self) -> &str {
        &self.0.label
    }

    /// Applies the field's normalisation function (or returns the input unchanged when none is set).
    #[must_use]
    pub fn normalise(&self, value: &str) -> String {
        match &self.0.normalise {
            Some(f) => f(value),
            None => value.to_owned(),
        }
    }

    pub(crate) fn ptr_eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    pub(crate) fn label_problem(&self) -> Option<String> {
        if !is_valid_label(&self.0.label) {
            Some(format!(
                "the label {:?} must match [a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+ and be at most {MAX_LABEL_LENGTH} characters, such as customer.identity-number",
                self.0.label
            ))
        } else {
            None
        }
    }
}

impl Debug for ProtectedField {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.debug_tuple("ProtectedField")
            .field(&self.0.label)
            .finish()
    }
}
