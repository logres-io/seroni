// Generated from conformance/measure/units.json. Keep in sync with conformance/measure/units.json.

export const Dimension = {
  MASS: "mass",
  LENGTH: "length",
  AREA: "area",
  VOLUME: "volume",
  COUNT: "count",
  TEMPERATURE: "temperature",
  PACKAGING: "packaging",
} as const;

export type Dimension = (typeof Dimension)[keyof typeof Dimension];

export interface UnitFactorEntry {
  readonly p: string;
  readonly q: string;
}

export interface UnitDataEntry {
  readonly code: UnitCode;
  readonly symbol: string;
  readonly dimension: Dimension;
  readonly factor: UnitFactorEntry | null;
  readonly offset: string | null;
  readonly aliases: readonly string[];
}

export const UNIT_DIMENSIONS = [
  { name: "mass" as Dimension, base: "KGM" },
  { name: "length" as Dimension, base: "MTR" },
  { name: "area" as Dimension, base: "MTK" },
  { name: "volume" as Dimension, base: "MTQ" },
  { name: "count" as Dimension, base: "C62" },
  { name: "temperature" as Dimension, base: "KEL" },
  { name: "packaging" as Dimension, base: null },
] as const;

export const UNIT_ENTRIES = [
  { code: "MGM", symbol: "mg", dimension: "mass" as Dimension, factor: { p: "0.000001", q: "1" }, offset: "0", aliases: ["mg"] },
  { code: "GRM", symbol: "g", dimension: "mass" as Dimension, factor: { p: "0.001", q: "1" }, offset: "0", aliases: ["g"] },
  { code: "KGM", symbol: "kg", dimension: "mass" as Dimension, factor: { p: "1", q: "1" }, offset: "0", aliases: ["kg","kgs"] },
  { code: "TNE", symbol: "t", dimension: "mass" as Dimension, factor: { p: "1000", q: "1" }, offset: "0", aliases: ["t"] },
  { code: "LBR", symbol: "lb", dimension: "mass" as Dimension, factor: { p: "0.45359237", q: "1" }, offset: "0", aliases: ["lb","lbs"] },
  { code: "ONZ", symbol: "oz", dimension: "mass" as Dimension, factor: { p: "0.028349523125", q: "1" }, offset: "0", aliases: ["oz"] },
  { code: "STN", symbol: "short ton", dimension: "mass" as Dimension, factor: { p: "907.18474", q: "1" }, offset: "0", aliases: ["short ton"] },
  { code: "LTN", symbol: "long ton", dimension: "mass" as Dimension, factor: { p: "1016.0469088", q: "1" }, offset: "0", aliases: ["long ton"] },
  { code: "MMT", symbol: "mm", dimension: "length" as Dimension, factor: { p: "0.001", q: "1" }, offset: "0", aliases: ["mm"] },
  { code: "CMT", symbol: "cm", dimension: "length" as Dimension, factor: { p: "0.01", q: "1" }, offset: "0", aliases: ["cm"] },
  { code: "MTR", symbol: "m", dimension: "length" as Dimension, factor: { p: "1", q: "1" }, offset: "0", aliases: ["m"] },
  { code: "KMT", symbol: "km", dimension: "length" as Dimension, factor: { p: "1000", q: "1" }, offset: "0", aliases: ["km"] },
  { code: "INH", symbol: "in", dimension: "length" as Dimension, factor: { p: "0.0254", q: "1" }, offset: "0", aliases: ["in"] },
  { code: "FOT", symbol: "ft", dimension: "length" as Dimension, factor: { p: "0.3048", q: "1" }, offset: "0", aliases: ["ft"] },
  { code: "YRD", symbol: "yd", dimension: "length" as Dimension, factor: { p: "0.9144", q: "1" }, offset: "0", aliases: ["yd"] },
  { code: "SMI", symbol: "mi", dimension: "length" as Dimension, factor: { p: "1609.344", q: "1" }, offset: "0", aliases: ["mi"] },
  { code: "NMI", symbol: "nmi", dimension: "length" as Dimension, factor: { p: "1852", q: "1" }, offset: "0", aliases: ["nmi"] },
  { code: "MTK", symbol: "m²", dimension: "area" as Dimension, factor: { p: "1", q: "1" }, offset: "0", aliases: ["m2"] },
  { code: "FTK", symbol: "ft²", dimension: "area" as Dimension, factor: { p: "0.09290304", q: "1" }, offset: "0", aliases: ["ft2"] },
  { code: "CMQ", symbol: "cm³", dimension: "volume" as Dimension, factor: { p: "0.000001", q: "1" }, offset: "0", aliases: ["cm3"] },
  { code: "MLT", symbol: "ml", dimension: "volume" as Dimension, factor: { p: "0.000001", q: "1" }, offset: "0", aliases: ["ml"] },
  { code: "LTR", symbol: "l", dimension: "volume" as Dimension, factor: { p: "0.001", q: "1" }, offset: "0", aliases: ["l","ltr"] },
  { code: "MTQ", symbol: "m³", dimension: "volume" as Dimension, factor: { p: "1", q: "1" }, offset: "0", aliases: ["m3"] },
  { code: "INQ", symbol: "in³", dimension: "volume" as Dimension, factor: { p: "0.000016387064", q: "1" }, offset: "0", aliases: ["in3"] },
  { code: "FTQ", symbol: "ft³", dimension: "volume" as Dimension, factor: { p: "0.028316846592", q: "1" }, offset: "0", aliases: ["ft3"] },
  { code: "GLL", symbol: "US gal", dimension: "volume" as Dimension, factor: { p: "0.003785411784", q: "1" }, offset: "0", aliases: ["US gal"] },
  { code: "GLI", symbol: "imp gal", dimension: "volume" as Dimension, factor: { p: "0.00454609", q: "1" }, offset: "0", aliases: ["imp gal"] },
  { code: "C62", symbol: "each", dimension: "count" as Dimension, factor: { p: "1", q: "1" }, offset: "0", aliases: ["each"] },
  { code: "EA", symbol: "each", dimension: "count" as Dimension, factor: { p: "1", q: "1" }, offset: "0", aliases: ["ea"] },
  { code: "H87", symbol: "piece", dimension: "count" as Dimension, factor: { p: "1", q: "1" }, offset: "0", aliases: ["pcs","piece"] },
  { code: "DZN", symbol: "dozen", dimension: "count" as Dimension, factor: { p: "12", q: "1" }, offset: "0", aliases: ["dozen"] },
  { code: "KEL", symbol: "K", dimension: "temperature" as Dimension, factor: { p: "1", q: "1" }, offset: "0", aliases: ["K"] },
  { code: "CEL", symbol: "°C", dimension: "temperature" as Dimension, factor: { p: "1", q: "1" }, offset: "273.15", aliases: ["degC"] },
  { code: "FAH", symbol: "°F", dimension: "temperature" as Dimension, factor: { p: "5", q: "9" }, offset: "459.67", aliases: ["degF"] },
  { code: "XPX", symbol: "pallet", dimension: "packaging" as Dimension, factor: null, offset: null, aliases: ["pallet","PX"] },
  { code: "XCT", symbol: "carton", dimension: "packaging" as Dimension, factor: null, offset: null, aliases: ["carton","CT"] },
  { code: "XCS", symbol: "case", dimension: "packaging" as Dimension, factor: null, offset: null, aliases: ["case","CS"] },
  { code: "XBX", symbol: "box", dimension: "packaging" as Dimension, factor: null, offset: null, aliases: ["box","BX"] },
  { code: "XPK", symbol: "pack", dimension: "packaging" as Dimension, factor: null, offset: null, aliases: ["pack","PK"] },
  { code: "XBG", symbol: "bag", dimension: "packaging" as Dimension, factor: null, offset: null, aliases: ["bag","BG"] },
  { code: "XCR", symbol: "crate", dimension: "packaging" as Dimension, factor: null, offset: null, aliases: ["crate","CR"] },
  { code: "XDR", symbol: "drum", dimension: "packaging" as Dimension, factor: null, offset: null, aliases: ["drum","DR"] },
] as const;

export type UnitCode = (typeof UNIT_ENTRIES)[number]["code"];
