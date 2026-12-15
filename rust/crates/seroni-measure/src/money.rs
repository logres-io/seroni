//! Money values and exchange rates (measure contract section 2).

use std::cmp::Ordering;
use std::fmt::{Display, Formatter, Result as FmtResult};

use jiff::Timestamp;
use num_bigint::BigInt;
use num_traits::{Signed, Zero};
use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::currency::Currency;
use crate::decimal::Decimal;
use crate::error::{
    CODE_ALLOCATION_INVALID, CODE_CURRENCY_MISMATCH, CODE_RATE_INVALID, CODE_SUM_EMPTY,
    MeasureError,
};
use crate::rounding::RoundingMode;

/// An exact [`Decimal`] amount in one [`Currency`].
///
/// Equality is numeric on the amount and exact on the currency (`10.0 ZAR == 10.00 ZAR`).
/// Serialises as `{"amount": "3132.48", "currency": "ZAR"}` with `amount` always a JSON string.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Money {
    amount: Decimal,
    currency: Currency,
}

impl Money {
    /// Creates a money value from an amount and currency.
    pub const fn new(amount: Decimal, currency: Currency) -> Self {
        Self { amount, currency }
    }

    /// Parses plain decimal text and an ISO 4217 currency code.
    pub fn parse(amount: &str, currency: &str) -> Result<Self, MeasureError> {
        let a = Decimal::parse(amount)?;
        let c = Currency::of(currency)?;
        Ok(Self::new(a, c))
    }

    /// Returns zero in `currency` at its minor-unit scale.
    pub fn zero(currency: Currency) -> Self {
        Self::new(Decimal::new(0, currency.minor_units()), currency)
    }

    /// Returns the amount.
    pub const fn amount(&self) -> &Decimal {
        &self.amount
    }

    /// Returns the currency.
    pub const fn currency(&self) -> Currency {
        self.currency
    }

    /// Reports whether the amount is zero.
    pub fn is_zero(&self) -> bool {
        self.amount.is_zero()
    }

    /// Returns the sign of the amount (`-1`, `0`, or `1`).
    pub fn signum(&self) -> i8 {
        self.amount.signum()
    }

    fn check_same(&self, other: &Self) -> Result<(), MeasureError> {
        if self.currency != other.currency {
            return Err(MeasureError::new(
                CODE_CURRENCY_MISMATCH,
                "the currencies differ",
            ));
        }
        Ok(())
    }

    /// Returns `self + other` at the larger scale.
    pub fn plus(&self, other: &Self) -> Result<Self, MeasureError> {
        self.check_same(other)?;
        Ok(Self::new(self.amount.add(&other.amount), self.currency))
    }

    /// Returns `self - other` at the larger scale.
    pub fn minus(&self, other: &Self) -> Result<Self, MeasureError> {
        self.check_same(other)?;
        Ok(Self::new(self.amount.sub(&other.amount), self.currency))
    }

    /// Returns `-self`.
    pub fn negate(&self) -> Self {
        Self::new(self.amount.neg(), self.currency)
    }

    /// Returns `|self|`.
    pub fn abs(&self) -> Self {
        Self::new(self.amount.abs(), self.currency)
    }

    /// Returns `self * factor`, unrounded (scales add).
    pub fn times(&self, factor: &Decimal) -> Self {
        Self::new(self.amount.mul(factor), self.currency)
    }

    /// Compares two amounts of the same currency.
    pub fn cmp_same(&self, other: &Self) -> Result<Ordering, MeasureError> {
        self.check_same(other)?;
        Ok(self.amount.cmp(&other.amount))
    }

    /// Sums a non-empty slice of money values in one currency.
    pub fn sum(values: &[Self]) -> Result<Self, MeasureError> {
        let Some((first, rest)) = values.split_first() else {
            return Err(MeasureError::new(
                CODE_SUM_EMPTY,
                "the sum of no amounts has no currency",
            ));
        };
        let mut total = first.clone();
        for v in rest {
            total = total.plus(v)?;
        }
        Ok(total)
    }

    /// Rounds `self` to its currency's minor units using `mode`.
    pub fn round(&self, mode: RoundingMode) -> Self {
        self.round_to(self.currency.minor_units(), mode)
    }

    /// Rounds `self` to `scale` using `mode`.
    pub fn round_to(&self, scale: i32, mode: RoundingMode) -> Self {
        Self::new(self.amount.round(scale, mode), self.currency)
    }

    /// Allocates `self` across `ratios` in minor units so that the parts sum exactly to
    /// `self.round(mode)`.
    pub fn allocate(
        &self,
        ratios: &[Decimal],
        mode: RoundingMode,
    ) -> Result<Vec<Self>, MeasureError> {
        if ratios.is_empty() {
            return Err(MeasureError::new(CODE_ALLOCATION_INVALID, "no ratios"));
        }
        let mut total = Decimal::zero();
        for r in ratios {
            if r.signum() < 0 {
                return Err(MeasureError::new(
                    CODE_ALLOCATION_INVALID,
                    "a ratio is negative",
                ));
            }
            total = total.add(r);
        }
        if total.is_zero() {
            return Err(MeasureError::new(
                CODE_ALLOCATION_INVALID,
                "every ratio is zero",
            ));
        }
        let scale = self.currency.minor_units();
        let rounded = self.amount.round(scale, mode);
        let negative = rounded.signum() < 0;
        let units = Decimal::from_bigint(rounded.abs().unscaled().clone(), 0);
        let mut parts = Vec::with_capacity(ratios.len());
        let mut given = BigInt::zero();
        for r in ratios {
            let p = units.mul(r).div(&total, 0, RoundingMode::Floor)?;
            let u = p.unscaled().clone();
            given += &u;
            parts.push(u);
        }
        let mut leftover = units.unscaled() - given;
        let one = BigInt::from(1_u8);
        for (part, ratio) in parts.iter_mut().zip(ratios) {
            if !leftover.is_positive() {
                break;
            }
            if ratio.signum() > 0 {
                *part += &one;
                leftover -= &one;
            }
        }
        let out = parts
            .into_iter()
            .map(|p| {
                let mut amt = Decimal::from_bigint(p, scale);
                if negative {
                    amt = amt.neg();
                }
                Self::new(amt, self.currency)
            })
            .collect();
        Ok(out)
    }
}

impl Display for Money {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        write!(f, "{} {}", self.amount, self.currency)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct MoneyWire {
    amount: String,
    currency: String,
}

impl Serialize for Money {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        MoneyWire {
            amount: self.amount.to_string(),
            currency: self.currency.code().to_owned(),
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Money {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let w = MoneyWire::deserialize(deserializer)?;
        Self::parse(&w.amount, &w.currency).map_err(D::Error::custom)
    }
}

/// An exchange rate from one currency to another as of an instant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExchangeRate {
    from: Currency,
    to: Currency,
    rate: Decimal,
    as_of: Timestamp,
}

impl ExchangeRate {
    /// Creates an exchange rate (`units of to` per `1 unit of from`).
    ///
    /// Returns [`CODE_RATE_INVALID`] when `rate <= 0`.
    pub fn new(
        from: Currency,
        to: Currency,
        rate: Decimal,
        as_of: Timestamp,
    ) -> Result<Self, MeasureError> {
        if rate.signum() <= 0 {
            return Err(MeasureError::new(
                CODE_RATE_INVALID,
                "the exchange rate must be greater than zero",
            ));
        }
        Ok(Self {
            from,
            to,
            rate,
            as_of,
        })
    }

    /// Source currency.
    pub const fn from(&self) -> Currency {
        self.from
    }

    /// Target currency.
    pub const fn to(&self) -> Currency {
        self.to
    }

    /// Rate multiplier.
    pub const fn rate(&self) -> &Decimal {
        &self.rate
    }

    /// Timestamp when the rate was valid.
    pub const fn as_of(&self) -> Timestamp {
        self.as_of
    }

    /// Converts `money` to the target currency, rounded to its minor units with `mode`.
    pub fn convert(&self, money: &Money, mode: RoundingMode) -> Result<Money, MeasureError> {
        if money.currency != self.from {
            return Err(MeasureError::new(
                CODE_CURRENCY_MISMATCH,
                "the amount is not in the rate's source currency",
            ));
        }
        Ok(Money::new(money.amount.mul(&self.rate), self.to).round(mode))
    }
}
