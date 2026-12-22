//! Setting types: how raw source text becomes a typed value (core contract section 4).

use std::time::Duration;

use super::duration;
use super::status::{ConfigUri, duration_iso8601};
use crate::secret::Secret;
use sealed::Malformed;

pub(crate) mod sealed {
    /// A text that does not have the expected shape.
    #[derive(Debug, Clone, Copy)]
    pub struct Malformed;

    /// The parsing half of [`super::SettingType`], sealed so the parsing rules stay the
    /// framework's.
    pub trait Parse: Sized {
        /// The accepted shape, for error messages (Java's `describe()`), for example "an integer".
        fn describe() -> String;
        /// Parses the text of a value; `Err` means "not of the expected shape".
        fn parse(text: &str) -> Result<Self, Malformed>;
        /// Safe display value for admin/tooling inspection (secrets are withheld by caller).
        fn display_value(&self) -> String;
        /// The value as text in a `.env` file (`config-schema --env`), which parses back to it.
        fn text_value(&self) -> String {
            self.display_value()
        }
        /// Whether values are secrets (never quoted in an error message).
        const SECRET: bool = false;
    }
}

/// A type a setting can have. Implemented for `String`, `i32`, `i64`, `u16`, `u32`, `u64`,
/// `bool`, `Duration`, `Vec<String>`, [`Secret`], and every [`ConfigEnum`].
pub trait SettingType: sealed::Parse + Clone + Send + Sync + 'static {
    /// The form a default takes in a `const` declaration: `&'static str` for `String`, the type
    /// itself for numbers, booleans, durations and enums, `&'static [&'static str]` for lists,
    /// [`NoDefault`] for secrets (which never have one).
    type Const: Copy + Send + Sync + 'static;

    /// Turns a declared default into a value.
    fn from_const(value: Self::Const) -> Self;
}

/// The default type of a secret setting: there is no value of it, so a secret cannot be given a
/// default.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoDefault {}

impl sealed::Parse for String {
    fn describe() -> String {
        "a string".to_owned()
    }
    fn parse(text: &str) -> Result<Self, Malformed> {
        Ok(text.to_owned())
    }
    fn display_value(&self) -> String {
        self.clone()
    }
}

impl SettingType for String {
    type Const = &'static str;
    fn from_const(value: &'static str) -> Self {
        value.to_owned()
    }
}

impl sealed::Parse for ConfigUri {
    fn describe() -> String {
        "a URI".to_owned()
    }
    fn parse(text: &str) -> Result<Self, Malformed> {
        Self::parse(text).map_err(|_| Malformed)
    }
    fn display_value(&self) -> String {
        self.redacted()
    }
}

impl SettingType for ConfigUri {
    type Const = &'static str;
    #[expect(
        clippy::expect_used,
        reason = "default URI literal in Setting::default"
    )]
    fn from_const(value: &'static str) -> Self {
        Self::parse(value).expect("default ConfigUri must be valid")
    }
}

macro_rules! integer_type {
    ($t:ty, $describe:literal) => {
        impl sealed::Parse for $t {
            fn describe() -> String {
                $describe.to_owned()
            }
            fn parse(text: &str) -> Result<Self, Malformed> {
                text.trim().parse().map_err(|_| Malformed)
            }
            fn display_value(&self) -> String {
                self.to_string()
            }
        }

        impl SettingType for $t {
            type Const = $t;
            fn from_const(value: $t) -> Self {
                value
            }
        }
    };
}

// Five integer types with the same parsing; the descriptions of i32 and i64 are the Java ones.
integer_type!(i32, "an integer");
integer_type!(i64, "a long integer");
integer_type!(u16, "an integer from 0 to 65535");
integer_type!(u32, "an integer from 0 to 4294967295");
integer_type!(u64, "a non-negative long integer");

impl sealed::Parse for bool {
    fn describe() -> String {
        "true or false".to_owned()
    }
    fn parse(text: &str) -> Result<Self, Malformed> {
        match text.trim() {
            "true" => Ok(true),
            "false" => Ok(false),
            _ => Err(Malformed),
        }
    }
    fn display_value(&self) -> String {
        self.to_string()
    }
}

impl SettingType for bool {
    type Const = bool;
    fn from_const(value: bool) -> Self {
        value
    }
}

impl sealed::Parse for Duration {
    fn describe() -> String {
        "a duration such as 500ms, 30s, 5m, 2h, 1d or PT30S".to_owned()
    }
    fn parse(text: &str) -> Result<Self, Malformed> {
        duration::parse(text.trim()).ok_or(Malformed)
    }
    fn display_value(&self) -> String {
        duration_iso8601(*self)
    }
    fn text_value(&self) -> String {
        duration_text(*self)
    }
}

/// A duration in the shortest whole unit of `h`, `m`, `s` or `ms` that holds it, else in Go's
/// `Duration.String` form (`1.5ms`): the text a `.env` file would give.
fn duration_text(d: Duration) -> String {
    let nanos = d.as_nanos();
    for (unit, size) in [
        ("h", 3_600_000_000_000_u128),
        ("m", 60_000_000_000),
        ("s", 1_000_000_000),
        ("ms", 1_000_000),
    ] {
        if nanos != 0 && nanos.is_multiple_of(size) {
            return format!("{}{unit}", nanos / size);
        }
    }
    if nanos == 0 {
        return "0s".to_owned();
    }
    let fraction = |n: u128, size: u128| {
        let whole = n / size;
        let rest = n % size;
        if rest == 0 {
            return whole.to_string();
        }
        let width = size.to_string().len() - 1;
        let digits = format!("{rest:0width$}");
        format!("{whole}.{}", digits.trim_end_matches('0'))
    };
    if nanos < 1_000 {
        return format!("{nanos}ns");
    }
    if nanos < 1_000_000 {
        return format!("{}\u{b5}s", fraction(nanos, 1_000));
    }
    if nanos < 1_000_000_000 {
        return format!("{}ms", fraction(nanos, 1_000_000));
    }
    let seconds = nanos / 1_000_000_000;
    let (hours, minutes, rest) = (seconds / 3600, (seconds / 60) % 60, seconds % 60);
    let mut out = String::new();
    if hours > 0 {
        out.push_str(&format!("{hours}h"));
    }
    if hours > 0 || minutes > 0 {
        out.push_str(&format!("{minutes}m"));
    }
    out.push_str(&format!(
        "{}s",
        fraction(rest * 1_000_000_000 + nanos % 1_000_000_000, 1_000_000_000)
    ));
    out
}

impl SettingType for Duration {
    type Const = Duration;
    fn from_const(value: Duration) -> Self {
        value
    }
}

impl sealed::Parse for Vec<String> {
    fn describe() -> String {
        "a list of strings (comma-separated text)".to_owned()
    }
    fn parse(text: &str) -> Result<Self, Malformed> {
        let t = text.trim();
        if t.is_empty() {
            Ok(Vec::new())
        } else {
            Ok(t.split(',').map(|p| p.trim().to_owned()).collect())
        }
    }
    fn display_value(&self) -> String {
        self.join(",")
    }
}

impl SettingType for Vec<String> {
    type Const = &'static [&'static str];
    fn from_const(value: &'static [&'static str]) -> Self {
        value.iter().map(|s| (*s).to_owned()).collect()
    }
}

impl sealed::Parse for Secret {
    fn describe() -> String {
        "a string".to_owned()
    }
    fn parse(text: &str) -> Result<Self, Malformed> {
        Ok(Secret::new(text))
    }
    fn display_value(&self) -> String {
        String::new()
    }
    const SECRET: bool = true;
}

impl SettingType for Secret {
    type Const = NoDefault;
    fn from_const(value: NoDefault) -> Self {
        match value {}
    }
}

/// An enum a setting can hold: one of its members, matched ignoring case and with `-` read as `_`
/// (`batch-size` matches `BATCH_SIZE`).
///
/// ```
/// use seroni_core::config::ConfigEnum;
/// #[derive(Clone, Copy, Debug, PartialEq)]
/// enum Mode { Fast, SlowStart }
/// impl ConfigEnum for Mode {
///     const VALUES: &'static [Self] = &[Mode::Fast, Mode::SlowStart];
///     fn name(self) -> &'static str {
///         match self { Mode::Fast => "FAST", Mode::SlowStart => "SLOW_START" }
///     }
/// }
/// ```
pub trait ConfigEnum: Copy + Send + Sync + 'static {
    /// Every member, in the order the error message lists them.
    const VALUES: &'static [Self];
    /// The member's name (Java's `name()`), conventionally `UPPER_SNAKE`.
    fn name(self) -> &'static str;
}

impl<E: ConfigEnum> sealed::Parse for E {
    fn describe() -> String {
        let names: Vec<&str> = E::VALUES.iter().map(|v| v.name()).collect();
        format!("one of {}", names.join(", "))
    }
    fn parse(text: &str) -> Result<Self, Malformed> {
        let t = text.trim().replace('-', "_");
        E::VALUES
            .iter()
            .copied()
            .find(|v| v.name().eq_ignore_ascii_case(&t))
            .ok_or(Malformed)
    }
    fn display_value(&self) -> String {
        self.name().to_owned()
    }
}

impl<E: ConfigEnum> SettingType for E {
    type Const = E;
    fn from_const(value: E) -> Self {
        value
    }
}
