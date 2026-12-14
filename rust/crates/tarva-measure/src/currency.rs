//! ISO 4217 currencies (measure contract section 2).

use std::collections::HashMap;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::str::FromStr;
use std::sync::OnceLock;

use serde::de::{Error as DeError, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::error::{CODE_CURRENCY_UNKNOWN, MeasureError};

/// Embedded copy of `conformance/measure/iso4217.json`.
pub const ISO4217_JSON: &str = include_str!("../data/iso4217.json");

#[derive(Deserialize)]
struct CurrencyDoc {
    currencies: Vec<CurrencyRow>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CurrencyRow {
    code: String,
    minor_units: i32,
}

struct CurrencyEntry {
    code: &'static str,
    minor_units: i32,
}

fn table() -> &'static HashMap<&'static str, CurrencyEntry> {
    static TABLE: OnceLock<HashMap<&'static str, CurrencyEntry>> = OnceLock::new();
    TABLE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "embedded iso4217.json is valid JSON")]
        let doc: CurrencyDoc =
            serde_json::from_str(ISO4217_JSON).expect("embedded iso4217.json must be valid");
        let mut map = HashMap::with_capacity(doc.currencies.len());
        for row in doc.currencies {
            let leaked: &'static str = Box::leak(row.code.into_boxed_str());
            map.insert(
                leaked,
                CurrencyEntry {
                    code: leaked,
                    minor_units: row.minor_units,
                },
            );
        }
        map
    })
}

/// An ISO 4217 alphabetic currency code from the embedded table.
///
/// A `Currency` is always valid (checked on construction) and `Copy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Currency {
    code: &'static str,
    minor_units: i32,
}

impl Currency {
    /// Looks up a currency by its three-letter uppercase ISO 4217 code (for example `"ZAR"`).
    ///
    /// Returns [`CODE_CURRENCY_UNKNOWN`] if the code is not in the table.
    pub fn of(code: &str) -> Result<Self, MeasureError> {
        let entry = table()
            .get(code)
            .ok_or_else(|| MeasureError::new(CODE_CURRENCY_UNKNOWN, "unknown currency code"))?;
        Ok(Self {
            code: entry.code,
            minor_units: entry.minor_units,
        })
    }

    /// Returns the three-letter uppercase ISO 4217 code.
    pub const fn code(self) -> &'static str {
        self.code
    }

    /// Returns the number of minor-unit decimal digits (`ZAR` = 2, `JPY` = 0, `BHD` = 3).
    pub const fn minor_units(self) -> i32 {
        self.minor_units
    }
}

impl Display for Currency {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(self.code)
    }
}

impl FromStr for Currency {
    type Err = MeasureError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::of(s)
    }
}

impl Serialize for Currency {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.code)
    }
}

impl<'de> Deserialize<'de> for Currency {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct CurrencyVisitor;
        impl Visitor<'_> for CurrencyVisitor {
            type Value = Currency;

            fn expecting(&self, formatter: &mut Formatter<'_>) -> FmtResult {
                formatter.write_str("an ISO 4217 currency code string")
            }

            fn visit_str<E: DeError>(self, v: &str) -> Result<Self::Value, E> {
                Currency::of(v).map_err(E::custom)
            }
        }
        deserializer.deserialize_str(CurrencyVisitor)
    }
}
