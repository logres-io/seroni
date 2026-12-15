//! Validation errors for [`crate`] (measure contract section 6).

use std::collections::BTreeMap;
use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::sync::OnceLock;

use seroni_core::ServiceError;

/// Text is not a plain decimal number.
pub const CODE_DECIMAL_INVALID: &str = "DECIMAL_INVALID";
/// Division by zero.
pub const CODE_DIVISION_BY_ZERO: &str = "DIVISION_BY_ZERO";
/// Exact conversion or division does not terminate in base 10.
pub const CODE_CONVERSION_INEXACT: &str = "CONVERSION_INEXACT";
/// Code is not in the ISO 4217 table.
pub const CODE_CURRENCY_UNKNOWN: &str = "CURRENCY_UNKNOWN";
/// Operation combines values of two different currencies.
pub const CODE_CURRENCY_MISMATCH: &str = "CURRENCY_MISMATCH";
/// Sum of an empty list of money values has no currency.
pub const CODE_SUM_EMPTY: &str = "SUM_EMPTY";
/// Allocation ratios are empty, contain a negative, or sum to zero.
pub const CODE_ALLOCATION_INVALID: &str = "ALLOCATION_INVALID";
/// Exchange rate or density factor is not greater than zero.
pub const CODE_RATE_INVALID: &str = "RATE_INVALID";
/// Text is not a known unit code or alias.
pub const CODE_UNIT_UNKNOWN: &str = "UNIT_UNKNOWN";
/// Operation combines units of two different dimensions.
pub const CODE_DIMENSION_MISMATCH: &str = "DIMENSION_MISMATCH";
/// Packaging unit cannot be converted outside a [`crate::Packaging`].
pub const CODE_NO_CONVERSION: &str = "NO_CONVERSION";
/// Temperature cannot be added, subtracted, multiplied, or priced per unit.
pub const CODE_TEMPERATURE_NOT_ADDITIVE: &str = "TEMPERATURE_NOT_ADDITIVE";
/// Unit is not a level of the given [`crate::Packaging`].
pub const CODE_UNIT_NOT_IN_PACKAGING: &str = "UNIT_NOT_IN_PACKAGING";
/// Packaging definition is invalid (bad first unit, non-packaging level, duplicate, or count <= 0).
pub const CODE_PACKAGING_INVALID: &str = "PACKAGING_INVALID";

/// A validation error from decimal, money, or unit operations.
///
/// Every failure carries a stable code from the measure contract (section 6) and a caller-safe
/// message, and maps to HTTP `400 Bad Request` via [`ServiceError`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeasureError {
    code: &'static str,
    message: &'static str,
}

impl MeasureError {
    /// Creates a new measure error with a contract code and caller-safe message.
    pub const fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }

    /// Returns the contract error code (for example `"CURRENCY_UNKNOWN"`).
    pub const fn code(&self) -> &'static str {
        self.code
    }

    /// Returns the caller-safe error message.
    pub const fn message(&self) -> &'static str {
        self.message
    }
}

impl Display for MeasureError {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        write!(f, "VALIDATION {}: {}", self.code, self.message)
    }
}

impl Error for MeasureError {}

impl ServiceError for MeasureError {
    fn http_status(&self) -> u16 {
        400
    }

    fn code(&self) -> &str {
        self.code
    }

    fn message(&self) -> &str {
        self.message
    }

    fn details(&self) -> &BTreeMap<String, String> {
        static EMPTY: OnceLock<BTreeMap<String, String>> = OnceLock::new();
        EMPTY.get_or_init(BTreeMap::new)
    }
}
