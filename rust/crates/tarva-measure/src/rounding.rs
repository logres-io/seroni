//! Rounding modes for exact decimal arithmetic (measure contract section 1).

use std::cmp::Ordering;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::str::FromStr;

use num_bigint::{BigInt, Sign};
use num_integer::Integer;
use num_traits::{Signed, Zero};

use crate::error::{CODE_DECIMAL_INVALID, MeasureError};

/// How a value is rounded when digits are dropped.
///
/// The seven modes match Java's `java.math.RoundingMode` (excluding `UNNECESSARY`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RoundingMode {
    /// Rounds away from zero.
    Up,
    /// Rounds toward zero (truncates).
    Down,
    /// Rounds toward positive infinity.
    Ceiling,
    /// Rounds toward negative infinity.
    Floor,
    /// Rounds to nearest neighbour, and away from zero on a tie.
    HalfUp,
    /// Rounds to nearest neighbour, and toward zero on a tie.
    HalfDown,
    /// Rounds to nearest neighbour, and to the even neighbour on a tie.
    HalfEven,
}

impl RoundingMode {
    /// Returns the canonical contract name (for example `"HALF_EVEN"`).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Up => "UP",
            Self::Down => "DOWN",
            Self::Ceiling => "CEILING",
            Self::Floor => "FLOOR",
            Self::HalfUp => "HALF_UP",
            Self::HalfDown => "HALF_DOWN",
            Self::HalfEven => "HALF_EVEN",
        }
    }
}

impl Display for RoundingMode {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(self.as_str())
    }
}

impl FromStr for RoundingMode {
    type Err = MeasureError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "UP" => Ok(Self::Up),
            "DOWN" => Ok(Self::Down),
            "CEILING" => Ok(Self::Ceiling),
            "FLOOR" => Ok(Self::Floor),
            "HALF_UP" => Ok(Self::HalfUp),
            "HALF_DOWN" => Ok(Self::HalfDown),
            "HALF_EVEN" => Ok(Self::HalfEven),
            _ => Err(MeasureError::new(
                CODE_DECIMAL_INVALID,
                "unknown rounding mode",
            )),
        }
    }
}

/// Returns `num / den` rounded to an integer with `mode`. Caller must ensure `den != 0`.
pub(crate) fn div_round(num: &BigInt, den: &BigInt, mode: RoundingMode) -> BigInt {
    let (q, r) = num.div_rem(den);
    if r.is_zero() {
        return q;
    }
    let negative = matches!(
        (num.sign(), den.sign()),
        (Sign::Minus, Sign::Plus) | (Sign::Plus, Sign::Minus)
    );
    let away = match mode {
        RoundingMode::Up => true,
        RoundingMode::Down => false,
        RoundingMode::Ceiling => !negative,
        RoundingMode::Floor => negative,
        RoundingMode::HalfUp | RoundingMode::HalfDown | RoundingMode::HalfEven => {
            let twice = r.abs() << 1_usize;
            let abs_den = den.abs();
            match twice.cmp(&abs_den) {
                Ordering::Greater => true,
                Ordering::Less => false,
                Ordering::Equal => match mode {
                    RoundingMode::HalfUp => true,
                    RoundingMode::HalfDown => false,
                    RoundingMode::HalfEven => q.bit(0),
                    RoundingMode::Up
                    | RoundingMode::Down
                    | RoundingMode::Ceiling
                    | RoundingMode::Floor => false,
                },
            }
        }
    };
    if !away {
        return q;
    }
    if negative {
        q - BigInt::from(1)
    } else {
        q + BigInt::from(1)
    }
}
