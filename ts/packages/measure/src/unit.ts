import { err, ok, type Result } from "@seroni/core";
import { Dimension, UNIT_ENTRIES, type UnitCode } from "./data/units.ts";
import { Decimal } from "./decimal.ts";
import { CODE_UNIT_UNKNOWN, measureError, type MeasureError } from "./error.ts";

export { Dimension, type UnitCode } from "./data/units.ts";

/** @internal */
export interface UnitDefinition {
  readonly code: UnitCode;
  readonly symbol: string;
  readonly dimension: Dimension;
  readonly p: Decimal;
  readonly q: Decimal;
  readonly offset: Decimal;
}

const UNIT_BY_CODE = new Map<string, Unit>();
const BUILTIN_ALIASES = new Map<string, Unit>();
const ALL_UNITS_MUT: Unit[] = [];

function mustGet(code: UnitCode): Unit {
  const u = UNIT_BY_CODE.get(code);
  if (u === undefined) {
    throw new Error(`Missing built-in unit: ${code}`);
  }
  return u;
}

/**
 * A built-in UN/ECE Recommendation 20 unit of measure (measure contract section 3.1).
 *
 * Always valid (constructed from built-in constants or parsed from the embedded table).
 * Output is always the Recommendation 20 code; `symbol` is for display.
 */
export class Unit {
  readonly #def: UnitDefinition;

  private constructor(def: UnitDefinition) {
    this.#def = def;
  }

  static {
    for (const entry of UNIT_ENTRIES) {
      const p = entry.factor !== null ? Decimal.mustParse(entry.factor.p) : Decimal.ZERO;
      const q = entry.factor !== null ? Decimal.mustParse(entry.factor.q) : Decimal.ZERO;
      const offset = entry.offset !== null ? Decimal.mustParse(entry.offset) : Decimal.ZERO;
      const def: UnitDefinition = Object.freeze({
        code: entry.code,
        symbol: entry.symbol,
        dimension: entry.dimension,
        p,
        q,
        offset,
      });
      const unit = new Unit(def);
      Object.freeze(unit);
      UNIT_BY_CODE.set(entry.code, unit);
      ALL_UNITS_MUT.push(unit);
      for (const alias of entry.aliases) {
        BUILTIN_ALIASES.set(alias.toLowerCase(), unit);
      }
    }
  }

  /** Milligram (`MGM`). */
  static readonly MGM: Unit = mustGet("MGM");
  /** Gram (`GRM`). */
  static readonly GRM: Unit = mustGet("GRM");
  /** Kilogram (`KGM`), base unit of mass. */
  static readonly KGM: Unit = mustGet("KGM");
  /** Tonne (`TNE`). */
  static readonly TNE: Unit = mustGet("TNE");
  /** Pound (`LBR`). */
  static readonly LBR: Unit = mustGet("LBR");
  /** Ounce (`ONZ`). */
  static readonly ONZ: Unit = mustGet("ONZ");
  /** Short ton (`STN`). */
  static readonly STN: Unit = mustGet("STN");
  /** Long ton (`LTN`). */
  static readonly LTN: Unit = mustGet("LTN");

  /** Millimetre (`MMT`). */
  static readonly MMT: Unit = mustGet("MMT");
  /** Centimetre (`CMT`). */
  static readonly CMT: Unit = mustGet("CMT");
  /** Metre (`MTR`), base unit of length. */
  static readonly MTR: Unit = mustGet("MTR");
  /** Kilometre (`KMT`). */
  static readonly KMT: Unit = mustGet("KMT");
  /** Inch (`INH`). */
  static readonly INH: Unit = mustGet("INH");
  /** Foot (`FOT`). */
  static readonly FOT: Unit = mustGet("FOT");
  /** Yard (`YRD`). */
  static readonly YRD: Unit = mustGet("YRD");
  /** Statute mile (`SMI`). */
  static readonly SMI: Unit = mustGet("SMI");
  /** Nautical mile (`NMI`). */
  static readonly NMI: Unit = mustGet("NMI");

  /** Square metre (`MTK`), base unit of area. */
  static readonly MTK: Unit = mustGet("MTK");
  /** Square foot (`FTK`). */
  static readonly FTK: Unit = mustGet("FTK");

  /** Cubic centimetre (`CMQ`). */
  static readonly CMQ: Unit = mustGet("CMQ");
  /** Millilitre (`MLT`). */
  static readonly MLT: Unit = mustGet("MLT");
  /** Litre (`LTR`). */
  static readonly LTR: Unit = mustGet("LTR");
  /** Cubic metre (`MTQ`), base unit of volume. */
  static readonly MTQ: Unit = mustGet("MTQ");
  /** Cubic inch (`INQ`). */
  static readonly INQ: Unit = mustGet("INQ");
  /** Cubic foot (`FTQ`). */
  static readonly FTQ: Unit = mustGet("FTQ");
  /** US gallon (`GLL`). */
  static readonly GLL: Unit = mustGet("GLL");
  /** Imperial gallon (`GLI`). */
  static readonly GLI: Unit = mustGet("GLI");

  /** One / each (`C62`), base unit of count. */
  static readonly C62: Unit = mustGet("C62");
  /** Each (`EA`). */
  static readonly EA: Unit = mustGet("EA");
  /** Piece (`H87`). */
  static readonly H87: Unit = mustGet("H87");
  /** Dozen (`DZN`). */
  static readonly DZN: Unit = mustGet("DZN");

  /** Kelvin (`KEL`), base unit of temperature. */
  static readonly KEL: Unit = mustGet("KEL");
  /** Degree Celsius (`CEL`). */
  static readonly CEL: Unit = mustGet("CEL");
  /** Degree Fahrenheit (`FAH`). */
  static readonly FAH: Unit = mustGet("FAH");

  /** Pallet (`XPX`). */
  static readonly XPX: Unit = mustGet("XPX");
  /** Carton (`XCT`). */
  static readonly XCT: Unit = mustGet("XCT");
  /** Case (`XCS`). */
  static readonly XCS: Unit = mustGet("XCS");
  /** Box (`XBX`). */
  static readonly XBX: Unit = mustGet("XBX");
  /** Pack (`XPK`). */
  static readonly XPK: Unit = mustGet("XPK");
  /** Bag (`XBG`). */
  static readonly XBG: Unit = mustGet("XBG");
  /** Crate (`XCR`). */
  static readonly XCR: Unit = mustGet("XCR");
  /** Drum (`XDR`). */
  static readonly XDR: Unit = mustGet("XDR");

  /** Parses a Recommendation 20 code (case-sensitive) or built-in alias (case-insensitive). */
  static of(text: string): Result<Unit, MeasureError> {
    return UnitRegistry.builtin().parse(text);
  }

  /** Alias for `Unit.of`. */
  static parse(text: string): Result<Unit, MeasureError> {
    return UnitRegistry.builtin().parse(text);
  }

  /** Parses a unit code or built-in alias for constants; throws on unknown unit. */
  static mustParse(text: string): Unit {
    const r = Unit.parse(text);
    if (!r.ok) {
      throw new Error(`${r.error.code}: ${r.error.message} (${JSON.stringify(text)})`);
    }
    return r.value;
  }

  /** Strictly parses a JSON wire value: must be a string unit code or built-in alias. */
  static fromJson(raw: unknown): Result<Unit, MeasureError> {
    if (typeof raw !== "string") {
      return err(measureError(CODE_UNIT_UNKNOWN, "unit wire value must be a JSON string"));
    }
    return Unit.parse(raw);
  }

  /** Returns all 42 built-in units in table order. */
  static all(): readonly Unit[] {
    return ALL_UNITS;
  }

  /** @internal */
  _def(): UnitDefinition {
    return this.#def;
  }

  /** UN/ECE Recommendation 20 code (for example `"KGM"`). */
  get code(): UnitCode {
    return this.#def.code;
  }

  /** Display symbol (for example `"kg"`, `"m³"`). */
  get symbol(): string {
    return this.#def.symbol;
  }

  /** Dimension of this unit. */
  get dimension(): Dimension {
    return this.#def.dimension;
  }

  /** Reports whether this is a packaging unit (`XPX`, `XCT`, ...). */
  isPackaging(): boolean {
    return this.#def.dimension === Dimension.PACKAGING;
  }

  /** Reports whether two units have the same code. */
  equals(other: Unit): boolean {
    return this.#def.code === other.#def.code;
  }

  /** Returns the Recommendation 20 code. */
  toString(): string {
    return this.#def.code;
  }

  /** Serialises as the Recommendation 20 code string. */
  toJSON(): string {
    return this.#def.code;
  }
}

const ALL_UNITS: readonly Unit[] = Object.freeze(ALL_UNITS_MUT);

/**
 * Immutable registry resolving unit codes, built-in aliases, and application-defined aliases
 * (measure contract section 3.1).
 */
export class UnitRegistry {
  static readonly #BUILTIN: UnitRegistry = (() => {
    const r = new UnitRegistry(new Map());
    Object.freeze(r);
    return r;
  })();

  readonly #extra: ReadonlyMap<string, Unit>;

  private constructor(extra: ReadonlyMap<string, Unit>) {
    this.#extra = extra;
  }

  /** Returns the built-in registry containing only built-in codes and aliases. */
  static builtin(): UnitRegistry {
    return UnitRegistry.#BUILTIN;
  }

  /**
   * Returns a new registry with an additional case-insensitive alias.
   *
   * Fails with `UNIT_UNKNOWN` if `alias` is blank or collides with any built-in code or built-in
   * alias.
   */
  with(alias: string, unit: Unit): Result<UnitRegistry, MeasureError> {
    const key = alias.toLowerCase();
    if (alias.trim().length === 0 || UNIT_BY_CODE.has(alias) || BUILTIN_ALIASES.has(key)) {
      return err(
        measureError(
          CODE_UNIT_UNKNOWN,
          "the alias is empty or already a built-in code or alias",
        ),
      );
    }
    const next = new Map(this.#extra);
    next.set(key, unit);
    return ok(new UnitRegistry(next));
  }

  /**
   * Resolves a code (case-sensitive), built-in alias (case-insensitive), or custom alias
   * (case-insensitive).
   */
  parse(text: string): Result<Unit, MeasureError> {
    const byCode = UNIT_BY_CODE.get(text);
    if (byCode !== undefined) {
      return ok(byCode);
    }
    const key = text.toLowerCase();
    const byAlias = BUILTIN_ALIASES.get(key);
    if (byAlias !== undefined) {
      return ok(byAlias);
    }
    const custom = this.#extra.get(key);
    if (custom !== undefined) {
      return ok(custom);
    }
    return err(measureError(CODE_UNIT_UNKNOWN, "unknown unit"));
  }
}
