import { err, ok, type Result } from "@seroni/core";
import { Decimal } from "./decimal.ts";
import {
  CODE_DECIMAL_INVALID,
  CODE_DIMENSION_MISMATCH,
  CODE_NO_CONVERSION,
  CODE_TEMPERATURE_NOT_ADDITIVE,
  CODE_UNIT_UNKNOWN,
  measureError,
  type MeasureError,
} from "./error.ts";
import type { RoundingMode } from "./rounding.ts";
import { Dimension, Unit } from "./unit.ts";

/** Wire JSON representation of a `Quantity` value (measure contract section 5). */
export interface QuantityJson {
  readonly value: string;
  readonly unit: string;
}

/**
 * Exact ratio `num / den` with `den > 0`, rounded once at the end.
 * @internal
 */
export class Fraction {
  readonly num: Decimal;
  readonly den: Decimal;

  constructor(num: Decimal, den: Decimal) {
    this.num = num;
    this.den = den;
  }

  times(x: Decimal): Fraction {
    return new Fraction(this.num.multiply(x), this.den);
  }

  dividedBy(x: Decimal): Fraction {
    return new Fraction(this.num, this.den.multiply(x));
  }

  round(scale: number, mode: RoundingMode): Result<Decimal, MeasureError> {
    return this.num.divide(this.den, scale, mode);
  }

  exact(): Result<Decimal, MeasureError> {
    return this.num.divideExact(this.den);
  }

  compareTo(other: Fraction): -1 | 0 | 1 {
    return this.num.multiply(other.den).compareTo(other.num.multiply(this.den));
  }
}

function checkConvertible(from: Unit, to: Unit): Result<void, MeasureError> {
  if (from.isPackaging() || to.isPackaging()) {
    return err(
      measureError(CODE_NO_CONVERSION, "a packaging unit converts only through a Packaging"),
    );
  }
  if (from.dimension !== to.dimension) {
    return err(
      measureError(CODE_DIMENSION_MISMATCH, "the units are of different dimensions"),
    );
  }
  return ok(undefined);
}

/**
 * An exact `Decimal` value in a `Unit` (measure contract section 3.2).
 *
 * Conversions within a dimension are computed as exact rational fractions and rounded once.
 * Equality (`equals`) is numeric value AND identical unit (`1000 GRM` does not equal `1 KGM`,
 * whereas `compareTo` returns `0`).
 */
export class Quantity {
  readonly #value: Decimal;
  readonly #unit: Unit;

  private constructor(value: Decimal, unit: Unit) {
    this.#value = value;
    this.#unit = unit;
  }

  /** Creates a quantity from a decimal value and unit. */
  static of(value: Decimal, unit: Unit): Quantity {
    return new Quantity(value, unit);
  }

  /** Parses plain decimal text and a unit code or built-in alias. */
  static parse(value: string, unit: string): Result<Quantity, MeasureError> {
    const v = Decimal.parse(value);
    if (!v.ok) return v;
    const u = Unit.parse(unit);
    if (!u.ok) return u;
    return ok(new Quantity(v.value, u.value));
  }

  /** Parses plain decimal text and a unit code or alias for constants; throws on invalid input. */
  static mustParse(value: string, unit: string): Quantity {
    const r = Quantity.parse(value, unit);
    if (!r.ok) {
      throw new Error(`${r.error.code}: ${r.error.message} (${JSON.stringify(value)}, ${JSON.stringify(unit)})`);
    }
    return r.value;
  }

  /**
   * Strictly parses wire JSON `{"value": "7831.2", "unit": "KGM"}`.
   * Both members are required, no unknown members are allowed, `value` must be a JSON string,
   * and `unit` may be a code or built-in alias (always serialised as the code).
   */
  static fromJson(raw: unknown): Result<Quantity, MeasureError> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return err(measureError(CODE_DECIMAL_INVALID, "quantity wire value must be a JSON object"));
    }
    const obj = raw as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (k !== "value" && k !== "unit") {
        return err(measureError(CODE_DECIMAL_INVALID, `unknown quantity property: ${k}`));
      }
    }
    if (!Object.prototype.hasOwnProperty.call(obj, "value") || typeof obj["value"] !== "string") {
      return err(measureError(CODE_DECIMAL_INVALID, "quantity value must be a plain decimal string"));
    }
    if (!Object.prototype.hasOwnProperty.call(obj, "unit") || typeof obj["unit"] !== "string") {
      return err(measureError(CODE_UNIT_UNKNOWN, "quantity unit must be a unit code or alias string"));
    }
    return Quantity.parse(obj["value"], obj["unit"]);
  }

  /** The decimal value. */
  get value(): Decimal {
    return this.#value;
  }

  /** The unit. */
  get unit(): Unit {
    return this.#unit;
  }

  /** Reports whether the value is zero. */
  isZero(): boolean {
    return this.#value.isZero();
  }

  /** Returns the sign of the value (`-1`, `0`, or `1`). */
  signum(): -1 | 0 | 1 {
    return this.#value.signum();
  }

  /**
   * Exact value in `target` unit as a rational fraction:
   * `((v + oF) * pF * qT - oT * qF * pT) / (qF * pT)`.
   * @internal
   */
  _fractionIn(target: Unit): Result<Fraction, MeasureError> {
    const check = checkConvertible(this.#unit, target);
    if (!check.ok) return check;
    const f = this.#unit._def();
    const t = target._def();
    const num = this.#value
      .add(f.offset)
      .multiply(f.p)
      .multiply(t.q)
      .subtract(t.offset.multiply(f.q).multiply(t.p));
    const den = f.q.multiply(t.p);
    return ok(new Fraction(num, den));
  }

  /** Converts within the same dimension, computed exactly and rounded once to `scale` with `mode`. */
  to(target: Unit, scale: number, mode: RoundingMode): Result<Quantity, MeasureError> {
    const frac = this._fractionIn(target);
    if (!frac.ok) return frac;
    const v = frac.value.round(scale, mode);
    if (!v.ok) return v;
    return ok(new Quantity(v.value, target));
  }

  /**
   * Converts without rounding to the smallest scale (at least `0`) that holds the result.
   * Returns `CONVERSION_INEXACT` when the result does not terminate in base 10.
   */
  toExact(target: Unit): Result<Quantity, MeasureError> {
    const frac = this._fractionIn(target);
    if (!frac.ok) return frac;
    const v = frac.value.exact();
    if (!v.ok) return v;
    return ok(new Quantity(v.value, target));
  }

  #addend(other: Quantity): Result<Decimal, MeasureError> {
    if (
      this.#unit.dimension === Dimension.TEMPERATURE ||
      other.#unit.dimension === Dimension.TEMPERATURE
    ) {
      return err(
        measureError(
          CODE_TEMPERATURE_NOT_ADDITIVE,
          "temperatures are not added or subtracted",
        ),
      );
    }
    if (this.#unit.equals(other.#unit)) {
      return ok(other.#value);
    }
    const converted = other.toExact(this.#unit);
    if (!converted.ok) return converted;
    return ok(converted.value.#value);
  }

  /** Adds `other` (converted exactly to `this.unit` first). */
  plus(other: Quantity): Result<Quantity, MeasureError> {
    const a = this.#addend(other);
    if (!a.ok) return a;
    return ok(new Quantity(this.#value.add(a.value), this.#unit));
  }

  /** Subtracts `other` (converted exactly to `this.unit` first). */
  minus(other: Quantity): Result<Quantity, MeasureError> {
    const a = this.#addend(other);
    if (!a.ok) return a;
    return ok(new Quantity(this.#value.subtract(a.value), this.#unit));
  }

  /** Multiplies the value by `factor` without rounding; fails with `TEMPERATURE_NOT_ADDITIVE` for temperatures. */
  times(factor: Decimal): Result<Quantity, MeasureError> {
    if (this.#unit.dimension === Dimension.TEMPERATURE) {
      return err(
        measureError(CODE_TEMPERATURE_NOT_ADDITIVE, "a temperature is not multiplied"),
      );
    }
    return ok(new Quantity(this.#value.multiply(factor), this.#unit));
  }

  #base(): Fraction {
    const d = this.#unit._def();
    return new Fraction(this.#value.add(d.offset).multiply(d.p), d.q);
  }

  /** Compares two quantities of the same dimension exactly across units (`-1`, `0`, or `1`). */
  compareTo(other: Quantity): Result<-1 | 0 | 1, MeasureError> {
    if (this.#unit.equals(other.#unit)) {
      return ok(this.#value.compareTo(other.#value));
    }
    const check = checkConvertible(this.#unit, other.#unit);
    if (!check.ok) return check;
    return ok(this.#base().compareTo(other.#base()));
  }

  /** Reports numeric equality on the value AND identical unit (`1000 GRM` != `1 KGM`). */
  equals(other: Quantity): boolean {
    return this.#unit.equals(other.#unit) && this.#value.equals(other.#value);
  }

  /** Formats as `"<value> <code>"` (for example `"7831.2 KGM"`). */
  toString(): string {
    return `${this.#value.toString()} ${this.#unit.code}`;
  }

  /** Serialises as `{"value": "7831.2", "unit": "KGM"}`. */
  toJSON(): QuantityJson {
    return {
      value: this.#value.toString(),
      unit: this.#unit.code,
    };
  }
}
