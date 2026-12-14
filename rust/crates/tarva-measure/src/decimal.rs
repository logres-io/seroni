//! Exact base-10 arithmetic (measure contract section 1).

use std::cmp::Ordering;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::hash::{Hash, Hasher};
use std::str::FromStr;

use num_bigint::{BigInt, Sign};
use num_integer::Integer;
use num_traits::{Signed, Zero};
use serde::de::{Error as DeError, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::error::{
    CODE_CONVERSION_INEXACT, CODE_DECIMAL_INVALID, CODE_DIVISION_BY_ZERO, MeasureError,
};
use crate::rounding::{RoundingMode, div_round};

/// An exact base-10 number: `unscaled * 10^(-scale)`.
///
/// Matches Java's `BigDecimal` scale and rounding rules:
/// - Plain decimal text only (`-?[0-9]+(\.[0-9]+)?`), keeping the scale when formatted.
/// - `add` and `sub` take the larger scale; `mul` adds the scales.
/// - `div` always names a scale and [`RoundingMode`]; `div_exact` succeeds only when the quotient
///   terminates in base 10.
/// - Equality and ordering are numeric (`2.0 == 2.00`).
#[derive(Debug, Clone)]
pub struct Decimal {
    unscaled: BigInt,
    scale: i32,
}

impl Default for Decimal {
    fn default() -> Self {
        Self::zero()
    }
}

impl Decimal {
    /// Returns zero at scale `0`.
    pub fn zero() -> Self {
        Self {
            unscaled: BigInt::zero(),
            scale: 0,
        }
    }

    /// Returns `unscaled * 10^(-scale)`: `Decimal::new(314, 2)` is `3.14`.
    pub fn new(unscaled: i64, scale: i32) -> Self {
        Self {
            unscaled: BigInt::from(unscaled),
            scale,
        }
    }

    /// Returns `unscaled * 10^(-scale)` from an arbitrary-precision [`BigInt`].
    pub const fn from_bigint(unscaled: BigInt, scale: i32) -> Self {
        Self { unscaled, scale }
    }

    /// Returns `n` at scale `0`.
    pub fn from_i64(n: i64) -> Self {
        Self::new(n, 0)
    }

    /// Parses plain decimal text (`-?[0-9]+(\.[0-9]+)?`), keeping its scale and dropping leading
    /// zeros. Rejects exponents, `+`, grouping, whitespace, and non-ASCII digits.
    pub fn parse(s: &str) -> Result<Self, MeasureError> {
        let bytes = s.as_bytes();
        let mut i = 0_usize;
        if bytes.first() == Some(&b'-') {
            i += 1;
        }
        let digits_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == digits_start {
            return Err(MeasureError::new(
                CODE_DECIMAL_INVALID,
                "not a plain decimal number",
            ));
        }
        let mut scale = 0_i32;
        if i < bytes.len() {
            if bytes[i] != b'.' {
                return Err(MeasureError::new(
                    CODE_DECIMAL_INVALID,
                    "not a plain decimal number",
                ));
            }
            i += 1;
            let frac_start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let frac_len = i - frac_start;
            if frac_len == 0 || i != bytes.len() {
                return Err(MeasureError::new(
                    CODE_DECIMAL_INVALID,
                    "not a plain decimal number",
                ));
            }
            scale = i32::try_from(frac_len).map_err(|_| {
                MeasureError::new(CODE_DECIMAL_INVALID, "decimal scale exceeds range")
            })?;
        }
        let stripped = s.replacen('.', "", 1);
        let unscaled = BigInt::parse_bytes(stripped.as_bytes(), 10)
            .ok_or_else(|| MeasureError::new(CODE_DECIMAL_INVALID, "not a plain decimal number"))?;
        Ok(Self { unscaled, scale })
    }

    /// Returns the unscaled integer (`3132.40` has unscaled `313240` at scale `2`).
    pub const fn unscaled(&self) -> &BigInt {
        &self.unscaled
    }

    /// Returns the number of digits after the decimal point (may be negative).
    pub const fn scale(&self) -> i32 {
        self.scale
    }

    /// Returns `-1`, `0`, or `1`.
    pub fn signum(&self) -> i8 {
        match self.unscaled.sign() {
            Sign::Minus => -1,
            Sign::NoSign => 0,
            Sign::Plus => 1,
        }
    }

    /// Reports whether this decimal is zero at any scale.
    pub fn is_zero(&self) -> bool {
        self.unscaled.is_zero()
    }

    /// Returns `-self` at the same scale.
    pub fn neg(&self) -> Self {
        Self {
            unscaled: -&self.unscaled,
            scale: self.scale,
        }
    }

    /// Returns `|self|` at the same scale.
    pub fn abs(&self) -> Self {
        Self {
            unscaled: self.unscaled.abs(),
            scale: self.scale,
        }
    }

    /// Returns `self + other` at the larger scale.
    pub fn add(&self, other: &Self) -> Self {
        let (a, b, scale) = align(self, other);
        Self {
            unscaled: a + b,
            scale,
        }
    }

    /// Returns `self - other` at the larger scale.
    pub fn sub(&self, other: &Self) -> Self {
        let (a, b, scale) = align(self, other);
        Self {
            unscaled: a - b,
            scale,
        }
    }

    /// Returns `self * other` exactly; the scales add.
    pub fn mul(&self, other: &Self) -> Self {
        Self {
            unscaled: &self.unscaled * &other.unscaled,
            scale: self.scale + other.scale,
        }
    }

    /// Returns `self` at `scale`: a larger scale appends zeros; a smaller scale rounds with `mode`.
    pub fn round(&self, scale: i32, mode: RoundingMode) -> Self {
        match scale.cmp(&self.scale) {
            Ordering::Equal => self.clone(),
            Ordering::Greater => {
                let diff = scale.abs_diff(self.scale);
                Self {
                    unscaled: &self.unscaled * pow10(diff),
                    scale,
                }
            }
            Ordering::Less => {
                let diff = self.scale.abs_diff(scale);
                Self {
                    unscaled: div_round(&self.unscaled, &pow10(diff), mode),
                    scale,
                }
            }
        }
    }

    /// Returns `self / other` at `scale`, rounded with `mode`.
    ///
    /// Returns [`CODE_DIVISION_BY_ZERO`] when `other` is zero.
    pub fn div(&self, other: &Self, scale: i32, mode: RoundingMode) -> Result<Self, MeasureError> {
        if other.is_zero() {
            return Err(MeasureError::new(CODE_DIVISION_BY_ZERO, "division by zero"));
        }
        let exp = i64::from(scale) + i64::from(other.scale) - i64::from(self.scale);
        let (num, den) = if exp >= 0 {
            let p = u32::try_from(exp).unwrap_or(u32::MAX);
            (&self.unscaled * pow10(p), other.unscaled.clone())
        } else {
            let p = u32::try_from(-exp).unwrap_or(u32::MAX);
            (self.unscaled.clone(), &other.unscaled * pow10(p))
        };
        Ok(Self {
            unscaled: div_round(&num, &den, mode),
            scale,
        })
    }

    /// Returns `self / other` without rounding, with the smallest scale (at least `0`) that holds
    /// the quotient.
    ///
    /// Returns [`CODE_DIVISION_BY_ZERO`] when `other` is zero, or [`CODE_CONVERSION_INEXACT`] when
    /// the quotient does not terminate in base 10.
    pub fn div_exact(&self, other: &Self) -> Result<Self, MeasureError> {
        if other.is_zero() {
            return Err(MeasureError::new(CODE_DIVISION_BY_ZERO, "division by zero"));
        }
        if self.is_zero() {
            return Ok(Self::zero());
        }
        // d/o = (ud * 10^so) / (uo * 10^sd) as a signed integer ratio.
        let exp = i64::from(other.scale) - i64::from(self.scale);
        let (mut num, mut den) = if exp >= 0 {
            let p = u32::try_from(exp).unwrap_or(u32::MAX);
            (&self.unscaled * pow10(p), other.unscaled.clone())
        } else {
            let p = u32::try_from(-exp).unwrap_or(u32::MAX);
            (self.unscaled.clone(), &other.unscaled * pow10(p))
        };
        let g = num.abs().gcd(&den.abs());
        num /= &g;
        den /= &g;
        if den.is_negative() {
            num = -num;
            den = -den;
        }
        let two = BigInt::from(2);
        let five = BigInt::from(5);
        let mut rest = den.clone();
        let mut twos = 0_u32;
        loop {
            let (q, r) = rest.div_rem(&two);
            if !r.is_zero() {
                break;
            }
            rest = q;
            twos += 1;
        }
        let mut fives = 0_u32;
        loop {
            let (q, r) = rest.div_rem(&five);
            if !r.is_zero() {
                break;
            }
            rest = q;
            fives += 1;
        }
        if rest != BigInt::from(1) {
            return Err(MeasureError::new(
                CODE_CONVERSION_INEXACT,
                "the exact result does not terminate",
            ));
        }
        let scale_u32 = twos.max(fives);
        let u = (num * pow10(scale_u32)) / den;
        let scale = i32::try_from(scale_u32).map_err(|_| {
            MeasureError::new(CODE_CONVERSION_INEXACT, "result scale exceeds range")
        })?;
        Ok(Self { unscaled: u, scale })
    }
}

fn align(a: &Decimal, b: &Decimal) -> (BigInt, BigInt, i32) {
    match a.scale.cmp(&b.scale) {
        Ordering::Equal => (a.unscaled.clone(), b.unscaled.clone(), a.scale),
        Ordering::Less => {
            let diff = b.scale.abs_diff(a.scale);
            (&a.unscaled * pow10(diff), b.unscaled.clone(), b.scale)
        }
        Ordering::Greater => {
            let diff = a.scale.abs_diff(b.scale);
            (a.unscaled.clone(), &b.unscaled * pow10(diff), a.scale)
        }
    }
}

fn pow10(n: u32) -> BigInt {
    BigInt::from(10_u8).pow(n)
}

impl PartialEq for Decimal {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl Eq for Decimal {}

impl PartialOrd for Decimal {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Decimal {
    fn cmp(&self, other: &Self) -> Ordering {
        let (a, b, _) = align(self, other);
        a.cmp(&b)
    }
}

impl Hash for Decimal {
    fn hash<H: Hasher>(&self, state: &mut H) {
        if self.unscaled.is_zero() {
            0_i32.hash(state);
            0_u8.hash(state);
            return;
        }
        let ten = BigInt::from(10_u8);
        let mut u = self.unscaled.clone();
        let mut s = self.scale;
        loop {
            let (q, r) = u.div_rem(&ten);
            if !r.is_zero() {
                break;
            }
            u = q;
            s -= 1;
        }
        u.hash(state);
        s.hash(state);
    }
}

impl Display for Decimal {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        if self.scale <= 0 {
            if self.unscaled.is_zero() {
                return f.write_str("0");
            }
            write!(f, "{}", self.unscaled)?;
            let zeros = self.scale.unsigned_abs() as usize;
            for _ in 0..zeros {
                f.write_str("0")?;
            }
            return Ok(());
        }
        let scale = self.scale as usize;
        let mut digits = self.unscaled.abs().to_string();
        if digits.len() <= scale {
            let pad = scale - digits.len() + 1;
            let mut padded = String::with_capacity(pad + digits.len());
            for _ in 0..pad {
                padded.push('0');
            }
            padded.push_str(&digits);
            digits = padded;
        }
        if self.unscaled.is_negative() {
            f.write_str("-")?;
        }
        let split = digits.len() - scale;
        f.write_str(&digits[..split])?;
        f.write_str(".")?;
        f.write_str(&digits[split..])
    }
}

impl FromStr for Decimal {
    type Err = MeasureError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl Serialize for Decimal {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_string())
    }
}

impl<'de> Deserialize<'de> for Decimal {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct DecimalVisitor;
        impl Visitor<'_> for DecimalVisitor {
            type Value = Decimal;

            fn expecting(&self, formatter: &mut Formatter<'_>) -> FmtResult {
                formatter.write_str("a plain decimal string")
            }

            fn visit_str<E: DeError>(self, v: &str) -> Result<Self::Value, E> {
                Decimal::parse(v).map_err(E::custom)
            }
        }
        deserializer.deserialize_str(DecimalVisitor)
    }
}
