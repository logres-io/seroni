//! UN/ECE Recommendation 20 units of measure (measure contract section 3.1).

use std::collections::HashMap;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::str::FromStr;
use std::sync::OnceLock;

use serde::de::{Error as DeError, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::decimal::Decimal;
use crate::error::{CODE_UNIT_UNKNOWN, MeasureError};

/// Embedded copy of `conformance/measure/units.json`.
pub const UNITS_JSON: &str = include_str!("../data/units.json");

/// What a unit measures: units convert only within one dimension.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Dimension {
    /// Base unit `KGM`.
    Mass,
    /// Base unit `MTR`.
    Length,
    /// Base unit `MTK`.
    Area,
    /// Base unit `MTQ`.
    Volume,
    /// Base unit `C62`.
    Count,
    /// Affine scale (converts, but is not added or multiplied); base unit `KEL`.
    Temperature,
    /// Packaging units (`XPX`, `XCT`, ...) have no base unit and convert only through a [`crate::Packaging`].
    Packaging,
}

impl Dimension {
    /// Returns the canonical lowercase name from `units.json`.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Mass => "mass",
            Self::Length => "length",
            Self::Area => "area",
            Self::Volume => "volume",
            Self::Count => "count",
            Self::Temperature => "temperature",
            Self::Packaging => "packaging",
        }
    }
}

impl Display for Dimension {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(self.as_str())
    }
}

pub(crate) struct UnitDef {
    pub(crate) code: &'static str,
    pub(crate) symbol: &'static str,
    pub(crate) dimension: Dimension,
    pub(crate) p: Decimal,
    pub(crate) q: Decimal,
    pub(crate) offset: Decimal,
}

struct UnitTable {
    by_code: HashMap<&'static str, UnitDef>,
    aliases: HashMap<String, &'static str>,
}

#[derive(Deserialize)]
struct UnitsDoc {
    units: Vec<UnitRow>,
}

#[derive(Deserialize)]
struct UnitRow {
    code: String,
    symbol: String,
    dimension: String,
    factor: Option<FactorRow>,
    offset: Option<String>,
    #[serde(default)]
    aliases: Vec<String>,
}

#[derive(Deserialize)]
struct FactorRow {
    p: String,
    q: String,
}

fn parse_dimension(s: &str) -> Option<Dimension> {
    match s {
        "mass" => Some(Dimension::Mass),
        "length" => Some(Dimension::Length),
        "area" => Some(Dimension::Area),
        "volume" => Some(Dimension::Volume),
        "count" => Some(Dimension::Count),
        "temperature" => Some(Dimension::Temperature),
        "packaging" => Some(Dimension::Packaging),
        _ => None,
    }
}

fn table() -> &'static UnitTable {
    static TABLE: OnceLock<UnitTable> = OnceLock::new();
    TABLE.get_or_init(|| {
        #[expect(clippy::expect_used, reason = "embedded units.json is valid JSON")]
        let doc: UnitsDoc =
            serde_json::from_str(UNITS_JSON).expect("embedded units.json must be valid");
        let mut by_code = HashMap::with_capacity(doc.units.len());
        let mut aliases = HashMap::new();
        for u in doc.units {
            let code: &'static str = Box::leak(u.code.into_boxed_str());
            let symbol: &'static str = Box::leak(u.symbol.into_boxed_str());
            #[expect(
                clippy::expect_used,
                reason = "embedded units.json has valid dimensions"
            )]
            let dimension = parse_dimension(u.dimension.as_str())
                .expect("embedded units.json has unknown dimension");
            #[expect(clippy::expect_used, reason = "embedded units.json has valid decimals")]
            let (p, q, offset) = match (u.factor, u.offset) {
                (Some(f), Some(off)) => (
                    Decimal::parse(&f.p).expect("valid factor p"),
                    Decimal::parse(&f.q).expect("valid factor q"),
                    Decimal::parse(&off).expect("valid offset"),
                ),
                _ => (Decimal::zero(), Decimal::zero(), Decimal::zero()),
            };
            for a in u.aliases {
                aliases.insert(a.to_lowercase(), code);
            }
            by_code.insert(
                code,
                UnitDef {
                    code,
                    symbol,
                    dimension,
                    p,
                    q,
                    offset,
                },
            );
        }
        UnitTable { by_code, aliases }
    })
}

/// A built-in UN/ECE Recommendation 20 unit of measure.
///
/// Always valid (constructed from built-in constants or parsed from the embedded table) and `Copy`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Unit {
    code: &'static str,
}

impl Unit {
    /// Milligram (`MGM`).
    pub const MGM: Self = Self { code: "MGM" };
    /// Gram (`GRM`).
    pub const GRM: Self = Self { code: "GRM" };
    /// Kilogram (`KGM`), base unit of mass.
    pub const KGM: Self = Self { code: "KGM" };
    /// Tonne (`TNE`).
    pub const TNE: Self = Self { code: "TNE" };
    /// Pound (`LBR`).
    pub const LBR: Self = Self { code: "LBR" };
    /// Ounce (`ONZ`).
    pub const ONZ: Self = Self { code: "ONZ" };
    /// Short ton (`STN`).
    pub const STN: Self = Self { code: "STN" };
    /// Long ton (`LTN`).
    pub const LTN: Self = Self { code: "LTN" };
    /// Millimetre (`MMT`).
    pub const MMT: Self = Self { code: "MMT" };
    /// Centimetre (`CMT`).
    pub const CMT: Self = Self { code: "CMT" };
    /// Metre (`MTR`), base unit of length.
    pub const MTR: Self = Self { code: "MTR" };
    /// Kilometre (`KMT`).
    pub const KMT: Self = Self { code: "KMT" };
    /// Inch (`INH`).
    pub const INH: Self = Self { code: "INH" };
    /// Foot (`FOT`).
    pub const FOT: Self = Self { code: "FOT" };
    /// Yard (`YRD`).
    pub const YRD: Self = Self { code: "YRD" };
    /// Statute mile (`SMI`).
    pub const SMI: Self = Self { code: "SMI" };
    /// Nautical mile (`NMI`).
    pub const NMI: Self = Self { code: "NMI" };
    /// Square metre (`MTK`), base unit of area.
    pub const MTK: Self = Self { code: "MTK" };
    /// Square foot (`FTK`).
    pub const FTK: Self = Self { code: "FTK" };
    /// Cubic centimetre (`CMQ`).
    pub const CMQ: Self = Self { code: "CMQ" };
    /// Millilitre (`MLT`).
    pub const MLT: Self = Self { code: "MLT" };
    /// Litre (`LTR`).
    pub const LTR: Self = Self { code: "LTR" };
    /// Cubic metre (`MTQ`), base unit of volume.
    pub const MTQ: Self = Self { code: "MTQ" };
    /// Cubic inch (`INQ`).
    pub const INQ: Self = Self { code: "INQ" };
    /// Cubic foot (`FTQ`).
    pub const FTQ: Self = Self { code: "FTQ" };
    /// US gallon (`GLL`).
    pub const GLL: Self = Self { code: "GLL" };
    /// Imperial gallon (`GLI`).
    pub const GLI: Self = Self { code: "GLI" };
    /// One / each (`C62`), base unit of count.
    pub const C62: Self = Self { code: "C62" };
    /// Each (`EA`).
    pub const EA: Self = Self { code: "EA" };
    /// Piece (`H87`).
    pub const H87: Self = Self { code: "H87" };
    /// Dozen (`DZN`).
    pub const DZN: Self = Self { code: "DZN" };
    /// Kelvin (`KEL`), base unit of temperature.
    pub const KEL: Self = Self { code: "KEL" };
    /// Degree Celsius (`CEL`).
    pub const CEL: Self = Self { code: "CEL" };
    /// Degree Fahrenheit (`FAH`).
    pub const FAH: Self = Self { code: "FAH" };
    /// Pallet (`XPX`).
    pub const XPX: Self = Self { code: "XPX" };
    /// Carton (`XCT`).
    pub const XCT: Self = Self { code: "XCT" };
    /// Case (`XCS`).
    pub const XCS: Self = Self { code: "XCS" };
    /// Box (`XBX`).
    pub const XBX: Self = Self { code: "XBX" };
    /// Pack (`XPK`).
    pub const XPK: Self = Self { code: "XPK" };
    /// Bag (`XBG`).
    pub const XBG: Self = Self { code: "XBG" };
    /// Crate (`XCR`).
    pub const XCR: Self = Self { code: "XCR" };
    /// Drum (`XDR`).
    pub const XDR: Self = Self { code: "XDR" };

    /// Parses a unit code (case-sensitive) or built-in alias (case-insensitive).
    pub fn parse(text: &str) -> Result<Self, MeasureError> {
        UnitRegistry::builtin().parse(text)
    }

    pub(crate) fn def(self) -> &'static UnitDef {
        #[expect(
            clippy::expect_used,
            reason = "Unit is only built from known table codes"
        )]
        table()
            .by_code
            .get(self.code)
            .expect("Unit code must exist in embedded units.json")
    }

    /// Returns the Recommendation 20 code (for example `"KGM"`).
    pub const fn code(self) -> &'static str {
        self.code
    }

    /// Returns the display symbol (for example `"kg"`, `"m³"`).
    pub fn symbol(self) -> &'static str {
        self.def().symbol
    }

    /// Returns the dimension of this unit.
    pub fn dimension(self) -> Dimension {
        self.def().dimension
    }

    /// Reports whether this is a packaging unit (`XPX`, `XCT`, ...).
    pub fn is_packaging(self) -> bool {
        self.dimension() == Dimension::Packaging
    }
}

impl Display for Unit {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(self.code)
    }
}

impl FromStr for Unit {
    type Err = MeasureError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse(s)
    }
}

impl Serialize for Unit {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.code)
    }
}

impl<'de> Deserialize<'de> for Unit {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct UnitVisitor;
        impl Visitor<'_> for UnitVisitor {
            type Value = Unit;

            fn expecting(&self, formatter: &mut Formatter<'_>) -> FmtResult {
                formatter.write_str("a UN/ECE Recommendation 20 unit code or alias")
            }

            fn visit_str<E: DeError>(self, v: &str) -> Result<Self::Value, E> {
                Unit::parse(v).map_err(E::custom)
            }
        }
        deserializer.deserialize_str(UnitVisitor)
    }
}

/// Immutable registry resolving unit codes, built-in aliases, and application-defined aliases.
#[derive(Debug, Clone, Default)]
pub struct UnitRegistry {
    extra: HashMap<String, Unit>,
}

impl UnitRegistry {
    /// Returns the registry containing only built-in codes and aliases.
    pub fn builtin() -> Self {
        Self {
            extra: HashMap::new(),
        }
    }

    /// Returns a new registry with an additional case-insensitive alias.
    ///
    /// Fails with [`CODE_UNIT_UNKNOWN`] if `alias` is blank or collides with any built-in code or
    /// built-in alias.
    pub fn with(&self, alias: &str, unit: Unit) -> Result<Self, MeasureError> {
        let key = alias.to_lowercase();
        let t = table();
        if alias.trim().is_empty() || t.by_code.contains_key(alias) || t.aliases.contains_key(&key)
        {
            return Err(MeasureError::new(
                CODE_UNIT_UNKNOWN,
                "the alias is empty or already a built-in code or alias",
            ));
        }
        let mut extra = self.extra.clone();
        extra.insert(key, unit);
        Ok(Self { extra })
    }

    /// Resolves a code (case-sensitive), built-in alias (case-insensitive), or custom alias
    /// (case-insensitive).
    pub fn parse(&self, text: &str) -> Result<Unit, MeasureError> {
        let t = table();
        if let Some(def) = t.by_code.get(text) {
            return Ok(Unit { code: def.code });
        }
        let key = text.to_lowercase();
        if let Some(&code) = t.aliases.get(&key) {
            return Ok(Unit { code });
        }
        if let Some(&unit) = self.extra.get(&key) {
            return Ok(unit);
        }
        Err(MeasureError::new(CODE_UNIT_UNKNOWN, "unknown unit"))
    }
}
