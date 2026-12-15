//! Unit pricing and chargeable weight (measure contract section 4).

use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::decimal::Decimal;
use crate::error::{
    CODE_DIMENSION_MISMATCH, CODE_NO_CONVERSION, CODE_RATE_INVALID, CODE_TEMPERATURE_NOT_ADDITIVE,
    MeasureError,
};
use crate::money::Money;
use crate::quantity::Quantity;
use crate::rounding::RoundingMode;
use crate::unit::{Dimension, Unit};

/// A price per unit (for example `0.40 ZAR` per `KGM`).
///
/// The unit cannot be a packaging unit or a temperature unit.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UnitPrice {
    price: Money,
    per: Unit,
}

impl UnitPrice {
    /// Creates a unit price for `per`.
    ///
    /// Fails with [`CODE_NO_CONVERSION`] for packaging units and [`CODE_TEMPERATURE_NOT_ADDITIVE`]
    /// for temperature units.
    pub fn new(price: Money, per: Unit) -> Result<Self, MeasureError> {
        if per.is_packaging() {
            return Err(MeasureError::new(
                CODE_NO_CONVERSION,
                "a price per packaging unit has no conversion",
            ));
        }
        if per.dimension() == Dimension::Temperature {
            return Err(MeasureError::new(
                CODE_TEMPERATURE_NOT_ADDITIVE,
                "a price per temperature unit is meaningless",
            ));
        }
        Ok(Self { price, per })
    }

    /// Returns the price of one unit.
    pub const fn price(&self) -> &Money {
        &self.price
    }

    /// Returns the unit the price is expressed per.
    pub const fn per(&self) -> Unit {
        self.per
    }

    /// Prices `q`: converts `q` to `self.per()` and multiplies by `self.price()` in one exact
    /// rational computation, rounded once to `scale` with `mode`.
    pub fn times(
        &self,
        q: &Quantity,
        scale: i32,
        mode: RoundingMode,
    ) -> Result<Money, MeasureError> {
        let f = q.fraction_in(self.per)?;
        let v = f.times(self.price.amount()).round(scale, mode)?;
        Ok(Money::new(v, self.price.currency()))
    }

    /// Prices `q` without rounding: converts `q` to `self.per()` exactly and multiplies by price.
    pub fn times_exact(&self, q: &Quantity) -> Result<Money, MeasureError> {
        let converted = q.to_exact(self.per)?;
        Ok(self.price.times(converted.value()))
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct UnitPriceWire {
    price: Money,
    per: Unit,
}

impl Serialize for UnitPrice {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        UnitPriceWire {
            price: self.price.clone(),
            per: self.per,
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for UnitPrice {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let w = UnitPriceWire::deserialize(deserializer)?;
        Self::new(w.price, w.per).map_err(D::Error::custom)
    }
}

/// Carrier volumetric density factor held as an exact ratio of `kg / m³`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DensityFactor {
    num: Decimal,
    den: Decimal,
}

impl DensityFactor {
    /// Factor expressed as kilograms per cubic metre (for example `167` for air, `333` for road).
    pub fn kg_per_cubic_metre(kg: Decimal) -> Result<Self, MeasureError> {
        Self::new(kg, Decimal::from_i64(1))
    }

    /// Factor expressed as cubic centimetres per kilogram (for example `6000`).
    pub fn divisor(cubic_centimetres_per_kg: Decimal) -> Result<Self, MeasureError> {
        Self::new(Decimal::from_i64(1_000_000), cubic_centimetres_per_kg)
    }

    fn new(num: Decimal, den: Decimal) -> Result<Self, MeasureError> {
        if num.signum() <= 0 || den.signum() <= 0 {
            return Err(MeasureError::new(
                CODE_RATE_INVALID,
                "the density factor must be greater than zero",
            ));
        }
        Ok(Self { num, den })
    }
}

/// Returns the larger of actual mass and volumetric mass (`volume * factor`) in `KGM`, computed
/// exactly and rounded once to `scale` with `mode`.
pub fn chargeable_weight(
    actual: &Quantity,
    volume: &Quantity,
    factor: &DensityFactor,
    scale: i32,
    mode: RoundingMode,
) -> Result<Quantity, MeasureError> {
    if actual.unit().dimension() != Dimension::Mass {
        return Err(MeasureError::new(
            CODE_DIMENSION_MISMATCH,
            "the actual weight must be a mass",
        ));
    }
    if volume.unit().dimension() != Dimension::Volume {
        return Err(MeasureError::new(
            CODE_DIMENSION_MISMATCH,
            "the volume must be a volume",
        ));
    }
    let actual_kg = actual.fraction_in(Unit::KGM)?;
    let cubic_metres = volume.fraction_in(Unit::MTQ)?;
    let volume_kg = cubic_metres.times(&factor.num).divided_by(&factor.den);
    let larger = if actual_kg.cmp_fraction(&volume_kg).is_ge() {
        actual_kg
    } else {
        volume_kg
    };
    let v = larger.round(scale, mode)?;
    Ok(Quantity::new(v, Unit::KGM))
}
