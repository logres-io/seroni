//! Browser-localized time, number, money, and quantity components
//! (`ui-kit/components/local-time.md`, `local-number.md`, `local-money.md`, `local-quantity.md`).

use jiff::Timestamp;
use serde::de;
use serde::{Deserialize, Deserializer};

use crate::html::{Html, HtmlBuf, RenderCtx};
use crate::kit::common::or_default;

const LOCALE_EXPR: &str = "document.documentElement.lang || undefined";
const LOCAL_TEXT_TARGET: &str = "el.firstElementChild.textContent = ";
const MAX_FRACTION_DIGITS: usize = 20;

fn deserialize_opt_datetime<'de, D>(deserializer: D) -> Result<Option<Timestamp>, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<String>::deserialize(deserializer)?;
    match opt {
        None => Ok(None),
        Some(s) if s.is_empty() => Ok(None),
        Some(s) => seroni_core::parse_instant(&s)
            .map(Some)
            .map_err(de::Error::custom),
    }
}

/// Props for [`local_time`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalTimeProps {
    /// Instant to display in UTC / browser-local time; `None` renders `empty`.
    #[serde(default, deserialize_with = "deserialize_opt_datetime")]
    pub at: Option<Timestamp>,
    /// When `true`, renders date-only (`toLocaleDateString` and `YYYY-MM-DD` fallback).
    #[serde(default)]
    pub date_only: bool,
    /// Text rendered when `at` is absent (defaults to `"-"`).
    #[serde(default)]
    pub empty: String,
}

/// Renders a UTC instant that the browser rewrites into the viewer's locale and time zone
/// (`local-time.md`).
#[must_use]
pub fn local_time(_ctx: &RenderCtx, p: &LocalTimeProps) -> Html {
    let Some(at) = p.at else {
        return Html::text(or_default(&p.empty, "-"));
    };
    let datetime = at.strftime("%Y-%m-%dT%H:%M:%SZ").to_string();
    let fn_name = if p.date_only {
        "toLocaleDateString"
    } else {
        "toLocaleString"
    };
    let expr = format!("{LOCAL_TEXT_TARGET}new Date('{datetime}').{fn_name}({LOCALE_EXPR})");
    let fallback = if p.date_only {
        at.strftime("%Y-%m-%d").to_string()
    } else {
        at.strftime("%Y-%m-%d %H:%M:%S UTC").to_string()
    };

    let mut b = HtmlBuf::new();
    b.open("time")
        .attr("datetime", &datetime)
        .attr("data-init", &expr)
        .gt()
        .open("span")
        .bool_attr("data-ignore-morph", true)
        .gt()
        .text(&fallback)
        .close("span")
        .close("time");
    b.finish()
}

fn is_plain_decimal(s: &str) -> bool {
    let bytes = s.as_bytes();
    let rest = bytes.strip_prefix(b"-").unwrap_or(bytes);
    if rest.is_empty() {
        return false;
    }
    if let Some(dot) = rest.iter().position(|&b| b == b'.') {
        let int_part = &rest[..dot];
        let frac_part = &rest[dot + 1..];
        !int_part.is_empty()
            && !frac_part.is_empty()
            && int_part.iter().all(u8::is_ascii_digit)
            && frac_part.iter().all(u8::is_ascii_digit)
    } else {
        rest.iter().all(u8::is_ascii_digit)
    }
}

#[expect(
    clippy::panic,
    reason = "contract section 3: non-decimal value entering a Datastar expression must panic"
)]
fn fraction_digits(component: &str, value: &str) -> usize {
    if !is_plain_decimal(value) {
        panic!("kit: {component}: {value:?} is not a plain decimal (-?[0-9]+(.[0-9]+)?)");
    }
    let frac_len = value.split_once('.').map_or(0, |(_, frac)| frac.len());
    if frac_len > MAX_FRACTION_DIGITS {
        panic!("kit: {component}: more than {MAX_FRACTION_DIGITS} fraction digits");
    }
    frac_len
}

fn digits_options(n: usize) -> String {
    format!("minimumFractionDigits: {n}, maximumFractionDigits: {n}")
}

fn number_format_expr(options: &str, value: &str) -> String {
    format!(
        "{LOCAL_TEXT_TARGET}new Intl.NumberFormat({LOCALE_EXPR}, {{{options}}}).format('{value}')"
    )
}

/// Props for [`local_number`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalNumberProps {
    /// Plain decimal text (`-?[0-9]+(.[0-9]+)?`); empty renders `empty`.
    #[serde(default)]
    pub value: String,
    /// Text rendered when `value` is empty (defaults to `"-"`).
    #[serde(default)]
    pub empty: String,
}

/// Renders a decimal number localized by the browser in the page's language (`local-number.md`).
#[must_use]
pub fn local_number(_ctx: &RenderCtx, p: &LocalNumberProps) -> Html {
    if p.value.is_empty() {
        return Html::text(or_default(&p.empty, "-"));
    }
    let digits = fraction_digits("LocalNumber", &p.value);
    let expr = number_format_expr(&digits_options(digits), &p.value);
    let mut b = HtmlBuf::new();
    b.open("data")
        .attr("value", &p.value)
        .attr("data-init", &expr)
        .gt()
        .open("span")
        .bool_attr("data-ignore-morph", true)
        .gt()
        .text(&p.value)
        .close("span")
        .close("data");
    b.finish()
}

/// Props for [`local_money`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalMoneyProps {
    /// Plain decimal amount; empty renders `empty`.
    #[serde(default)]
    pub amount: String,
    /// Three-letter uppercase ISO 4217 currency code (e.g. `"ZAR"`, `"USD"`).
    #[serde(default)]
    pub currency: String,
    /// Optional explicit fraction digit count (`0..=20`); when `None`, uses currency minor units.
    #[serde(default)]
    pub digits: Option<i32>,
    /// Text rendered when `amount` is empty (defaults to `"-"`).
    #[serde(default)]
    pub empty: String,
}

#[expect(
    clippy::panic,
    reason = "contract section 3: invalid currency code entering a Datastar expression must panic"
)]
fn check_currency(currency: &str) -> &str {
    if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_uppercase()) {
        panic!("kit: LocalMoney: {currency:?} is not a currency code (three capital letters)");
    }
    currency
}

#[expect(
    clippy::panic,
    reason = "contract section 3: out-of-range fraction digits must panic"
)]
fn check_money_digits(d: i32) -> usize {
    if let Ok(n) = usize::try_from(d)
        && n <= MAX_FRACTION_DIGITS
    {
        return n;
    }
    panic!("kit: LocalMoney: digits must be 0 to {MAX_FRACTION_DIGITS}");
}

/// Renders a monetary amount localized in currency style (`local-money.md`).
#[must_use]
pub fn local_money(_ctx: &RenderCtx, p: &LocalMoneyProps) -> Html {
    if p.amount.is_empty() {
        return Html::text(or_default(&p.empty, "-"));
    }
    fraction_digits("LocalMoney", &p.amount);
    let currency = check_currency(&p.currency);
    let mut opts = format!("style: 'currency', currency: '{currency}'");
    if let Some(d) = p.digits {
        let n = check_money_digits(d);
        opts.push_str(", ");
        opts.push_str(&digits_options(n));
    }
    let expr = number_format_expr(&opts, &p.amount);
    let fallback = format!("{} {currency}", p.amount);

    let mut b = HtmlBuf::new();
    b.open("data")
        .attr("value", &p.amount)
        .attr("data-currency", currency)
        .attr("data-init", &expr)
        .gt()
        .open("span")
        .bool_attr("data-ignore-morph", true)
        .gt()
        .text(&fallback)
        .close("span")
        .close("data");
    b.finish()
}

/// Props for [`local_quantity`].
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalQuantityProps {
    /// Plain decimal value; empty renders `empty`.
    #[serde(default)]
    pub value: String,
    /// Unit symbol rendered as escaped text after the localized number.
    #[serde(default)]
    pub unit: String,
    /// Text rendered when `value` is empty (defaults to `"-"`).
    #[serde(default)]
    pub empty: String,
}

/// Renders a measured quantity and its unit symbol (`local-quantity.md`).
#[must_use]
pub fn local_quantity(_ctx: &RenderCtx, p: &LocalQuantityProps) -> Html {
    if p.value.is_empty() {
        return Html::text(or_default(&p.empty, "-"));
    }
    let digits = fraction_digits("LocalQuantity", &p.value);
    let expr = number_format_expr(&digits_options(digits), &p.value);

    let mut b = HtmlBuf::new();
    b.open("data").attr("value", &p.value);
    if !p.unit.is_empty() {
        b.attr("data-unit", &p.unit);
    }
    b.attr("data-init", &expr)
        .gt()
        .open("span")
        .bool_attr("data-ignore-morph", true)
        .gt()
        .text(&p.value)
        .close("span");
    if !p.unit.is_empty() {
        b.text(" ").text(&p.unit);
    }
    b.close("data");
    b.finish()
}
