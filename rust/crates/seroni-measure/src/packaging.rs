//! Product packaging hierarchies (measure contract section 3.3).

use num_bigint::BigInt;

use crate::decimal::Decimal;
use crate::error::{CODE_PACKAGING_INVALID, CODE_UNIT_NOT_IN_PACKAGING, MeasureError};
use crate::quantity::{Fraction, Quantity};
use crate::rounding::RoundingMode;
use crate::unit::{Dimension, Unit};

/// Packaging hierarchy for one product (for example `C62` -> `XCT` x24 -> `XPX` x40).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Packaging {
    levels: Vec<Unit>,
    per: Vec<BigInt>,
}

impl Packaging {
    /// Starts a packaging hierarchy at its smallest handling unit (must be a count or mass unit).
    pub fn new(first: Unit) -> Result<Self, MeasureError> {
        if !matches!(first.dimension(), Dimension::Count | Dimension::Mass) {
            return Err(MeasureError::new(
                CODE_PACKAGING_INVALID,
                "the first unit must be a count or mass unit",
            ));
        }
        Ok(Self {
            levels: vec![first],
            per: vec![BigInt::from(1_u8)],
        })
    }

    /// Returns a new packaging with an additional level above the current highest level.
    ///
    /// `unit` must be a packaging unit not already in this packaging, and `count` must be `>= 1`.
    pub fn level(&self, unit: Unit, count: i64) -> Result<Self, MeasureError> {
        if !unit.is_packaging() {
            return Err(MeasureError::new(
                CODE_PACKAGING_INVALID,
                "a level above the first must be a packaging unit",
            ));
        }
        if self.levels.contains(&unit) {
            return Err(MeasureError::new(
                CODE_PACKAGING_INVALID,
                "a unit is used twice",
            ));
        }
        if count <= 0 {
            return Err(MeasureError::new(
                CODE_PACKAGING_INVALID,
                "a level holds a positive number of the level below",
            ));
        }
        let mut levels = self.levels.clone();
        levels.push(unit);
        let mut per = self.per.clone();
        per.push(BigInt::from(count));
        Ok(Self { levels, per })
    }

    /// Returns the levels from smallest to largest.
    pub fn levels(&self) -> &[Unit] {
        &self.levels
    }

    fn size(&self, level: usize) -> Decimal {
        let mut n = BigInt::from(1_u8);
        for factor in &self.per[1..=level] {
            n *= factor;
        }
        Decimal::from_bigint(n, 0)
    }

    fn index(&self, unit: Unit) -> Result<usize, MeasureError> {
        self.levels.iter().position(|&u| u == unit).ok_or_else(|| {
            MeasureError::new(
                CODE_UNIT_NOT_IN_PACKAGING,
                "the unit is not a level of the packaging",
            )
        })
    }

    fn fraction(&self, q: &Quantity, to: Unit) -> Result<Fraction, MeasureError> {
        let from = self.index(q.unit())?;
        let target = self.index(to)?;
        Ok(Fraction {
            num: q.value().mul(&self.size(from)),
            den: self.size(target),
        })
    }

    /// Converts between two levels of this packaging, rounded once to `scale` with `mode`.
    pub fn convert(
        &self,
        q: &Quantity,
        to: Unit,
        scale: i32,
        mode: RoundingMode,
    ) -> Result<Quantity, MeasureError> {
        let f = self.fraction(q, to)?;
        let v = f.round(scale, mode)?;
        Ok(Quantity::new(v, to))
    }

    /// Converts between two levels without rounding.
    pub fn convert_exact(&self, q: &Quantity, to: Unit) -> Result<Quantity, MeasureError> {
        let f = self.fraction(q, to)?;
        let v = f.exact()?;
        Ok(Quantity::new(v, to))
    }

    /// Breaks `q` down into whole units from the largest level down, leaving any fractional
    /// remainder at the smallest level.
    pub fn breakdown(&self, q: &Quantity) -> Result<Vec<Quantity>, MeasureError> {
        let from = self.index(q.unit())?;
        let negative = q.value().signum() < 0;
        let mut rest = q.value().abs().mul(&self.size(from));
        if rest.scale() < 0 {
            rest = rest.round(0, RoundingMode::Down);
        }
        let mut out = Vec::with_capacity(self.levels.len());
        for level in (1..self.levels.len()).rev() {
            let sz = self.size(level);
            let whole = rest.div(&sz, 0, RoundingMode::Floor)?;
            rest = rest.sub(&whole.mul(&sz));
            out.push(Quantity::new(signed(whole, negative), self.levels[level]));
        }
        out.push(Quantity::new(signed(rest, negative), self.levels[0]));
        Ok(out)
    }
}

fn signed(d: Decimal, negative: bool) -> Decimal {
    if negative { d.neg() } else { d }
}
