//! Exact decimal arithmetic, ISO 4217 currencies and money, UN/ECE Recommendation 20 units,
//! quantities, packaging, unit prices, and chargeable weight (`docs/contracts/measure.md`).

mod currency;
mod decimal;
mod error;
mod money;
mod packaging;
mod price;
mod quantity;
mod rounding;
mod unit;

pub use currency::{Currency, ISO4217_JSON};
pub use decimal::Decimal;
pub use error::{
    CODE_ALLOCATION_INVALID, CODE_CONVERSION_INEXACT, CODE_CURRENCY_MISMATCH,
    CODE_CURRENCY_UNKNOWN, CODE_DECIMAL_INVALID, CODE_DIMENSION_MISMATCH, CODE_DIVISION_BY_ZERO,
    CODE_NO_CONVERSION, CODE_PACKAGING_INVALID, CODE_RATE_INVALID, CODE_SUM_EMPTY,
    CODE_TEMPERATURE_NOT_ADDITIVE, CODE_UNIT_NOT_IN_PACKAGING, CODE_UNIT_UNKNOWN, MeasureError,
};
pub use money::{ExchangeRate, Money};
pub use packaging::Packaging;
pub use price::{DensityFactor, UnitPrice, chargeable_weight};
pub use quantity::Quantity;
pub use rounding::RoundingMode;
pub use unit::{Dimension, UNITS_JSON, Unit, UnitRegistry};
