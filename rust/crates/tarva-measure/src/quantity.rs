//! Quantities and exact unit conversions (measure contract section 3.2).

use std::cmp::Ordering;
use std::fmt::{Display, Formatter, Result as FmtResult};

use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::decimal::Decimal;
use crate::error::{
    CODE_DIMENSION_MISMATCH, CODE_NO_CONVERSION, CODE_TEMPERATURE_NOT_ADDITIVE, MeasureError,
};
use crate::rounding::RoundingMode;
use crate::unit::{Dimension, Unit};

/// Exact ratio `num / den` with `den > 0`, rounded once at the end.
#[derive(Debug, Clone)]
pub(crate) struct Fraction {
    pub(crate) num: Decimal,
    pub(crate) den: Decimal,
}

impl Fraction {
    pub(crate) fn times(&self, x: &Decimal) -> Self {
        Self {
            num: self.num.mul(x),
            den: self.den.clone(),
        }
    }

    pub(crate) fn divided_by(&self, x: &Decimal) -> Self {
        Self {
            num: self.num.clone(),
            den: self.den.mul(x),
        }
    }

    pub(crate) fn round(&self, scale: i32, mode: RoundingMode) -> Result<Decimal, MeasureError> {
        self.num.div(&self.den, scale, mode)
    }

    pub(crate) fn exact(&self) -> Result<Decimal, MeasureError> {
        self.num.div_exact(&self.den)
    }

    pub(crate) fn cmp_fraction(&self, other: &Self) -> Ordering {
        self.num.mul(&other.den).cmp(&other.num.mul(&self.den))
    }
}

/// An exact [`Decimal`] value in a [`Unit`].
///
/// Conversions within a dimension are computed as exact rational fractions and rounded once.
/// Equality (`PartialEq`) is numeric value AND identical unit (`1000 GRM != 1 KGM`, while
/// `cmp_quantity` returns `Ordering::Equal`).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Quantity {
    value: Decimal,
    unit: Unit,
}

impl Quantity {
    /// Creates a quantity from a decimal value and unit.
    pub const fn new(value: Decimal, unit: Unit) -> Self {
        Self { value, unit }
    }

    /// Parses plain decimal text and a unit code or built-in alias.
    pub fn parse(value: &str, unit: &str) -> Result<Self, MeasureError> {
        let v = Decimal::parse(value)?;
        let u = Unit::parse(unit)?;
        Ok(Self::new(v, u))
    }

    /// Returns the value.
    pub const fn value(&self) -> &Decimal {
        &self.value
    }

    /// Returns the unit.
    pub const fn unit(&self) -> Unit {
        self.unit
    }

    /// Reports whether the value is zero.
    pub fn is_zero(&self) -> bool {
        self.value.is_zero()
    }

    /// Returns the sign of the value (`-1`, `0`, or `1`).
    pub fn signum(&self) -> i8 {
        self.value.signum()
    }

    pub(crate) fn fraction_in(&self, target: Unit) -> Result<Fraction, MeasureError> {
        check_convertible(self.unit, target)?;
        let f = self.unit.def();
        let t = target.def();
        // ((v + oF) * pF * qT - oT * qF * pT) / (qF * pT)
        let num = self
            .value
            .add(&f.offset)
            .mul(&f.p)
            .mul(&t.q)
            .sub(&t.offset.mul(&f.q).mul(&t.p));
        let den = f.q.mul(&t.p);
        Ok(Fraction { num, den })
    }

    /// Converts within the same dimension, computed exactly and rounded once to `scale` with `mode`.
    pub fn to(&self, target: Unit, scale: i32, mode: RoundingMode) -> Result<Self, MeasureError> {
        let f = self.fraction_in(target)?;
        let v = f.round(scale, mode)?;
        Ok(Self::new(v, target))
    }

    /// Converts without rounding to the smallest scale (at least `0`) that holds the result.
    ///
    /// Fails with [`crate::CODE_CONVERSION_INEXACT`] if the result does not terminate in base 10.
    pub fn to_exact(&self, target: Unit) -> Result<Self, MeasureError> {
        let f = self.fraction_in(target)?;
        let v = f.exact()?;
        Ok(Self::new(v, target))
    }

    fn addend(&self, other: &Self) -> Result<Decimal, MeasureError> {
        if self.unit.dimension() == Dimension::Temperature
            || other.unit.dimension() == Dimension::Temperature
        {
            return Err(MeasureError::new(
                CODE_TEMPERATURE_NOT_ADDITIVE,
                "temperatures are not added or subtracted",
            ));
        }
        if self.unit == other.unit {
            return Ok(other.value.clone());
        }
        Ok(other.to_exact(self.unit)?.value)
    }

    /// Adds `other` (converted exactly to `self`'s unit first).
    pub fn plus(&self, other: &Self) -> Result<Self, MeasureError> {
        let a = self.addend(other)?;
        Ok(Self::new(self.value.add(&a), self.unit))
    }

    /// Subtracts `other` (converted exactly to `self`'s unit first).
    pub fn minus(&self, other: &Self) -> Result<Self, MeasureError> {
        let a = self.addend(other)?;
        Ok(Self::new(self.value.sub(&a), self.unit))
    }

    /// Multiplies the value by `factor` without rounding; fails for temperature units.
    pub fn times(&self, factor: &Decimal) -> Result<Self, MeasureError> {
        if self.unit.dimension() == Dimension::Temperature {
            return Err(MeasureError::new(
                CODE_TEMPERATURE_NOT_ADDITIVE,
                "a temperature is not multiplied",
            ));
        }
        Ok(Self::new(self.value.mul(factor), self.unit))
    }

    fn base(&self) -> Fraction {
        let d = self.unit.def();
        Fraction {
            num: self.value.add(&d.offset).mul(&d.p),
            den: d.q.clone(),
        }
    }

    /// Compares two quantities of the same dimension exactly across units.
    pub fn cmp_quantity(&self, other: &Self) -> Result<Ordering, MeasureError> {
        if self.unit == other.unit {
            return Ok(self.value.cmp(&other.value));
        }
        check_convertible(self.unit, other.unit)?;
        Ok(self.base().cmp_fraction(&other.base()))
    }
}

fn check_convertible(from: Unit, to: Unit) -> Result<(), MeasureError> {
    if from.is_packaging() || to.is_packaging() {
        return Err(MeasureError::new(
            CODE_NO_CONVERSION,
            "a packaging unit converts only through a Packaging",
        ));
    }
    if from.dimension() != to.dimension() {
        return Err(MeasureError::new(
            CODE_DIMENSION_MISMATCH,
            "the units are of different dimensions",
        ));
    }
    Ok(())
}

impl Display for Quantity {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        write!(f, "{} {}", self.value, self.unit)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct QuantityWire {
    value: String,
    unit: String,
}

impl Serialize for Quantity {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        QuantityWire {
            value: self.value.to_string(),
            unit: self.unit.code().to_owned(),
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for Quantity {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let w = QuantityWire::deserialize(deserializer)?;
        Self::parse(&w.value, &w.unit).map_err(D::Error::custom)
    }
}
