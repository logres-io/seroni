import { err, ok, type Result } from "@seroni/core";
import {
  CODE_CONVERSION_INEXACT,
  CODE_DECIMAL_INVALID,
  CODE_DIVISION_BY_ZERO,
  measureError,
  type MeasureError,
} from "./error.ts";
import { divRound, type RoundingMode } from "./rounding.ts";

const PLAIN_DECIMAL_RE = /^-?[0-9]+(?:\.[0-9]+)?$/;

const POW10_CACHE: readonly bigint[] = Array.from({ length: 37 }, (_, i) => 10n ** BigInt(i));

function pow10(n: number): bigint {
  const cached = POW10_CACHE[n];
  if (cached !== undefined) {
    return cached;
  }
  return 10n ** BigInt(n);
}

function absBigInt(n: bigint): bigint {
  return n < 0n ? -n : n;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a;
  let y = b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function assertValidScale(scale: number): void {
  if (!Number.isSafeInteger(scale)) {
    throw new RangeError(`Decimal scale must be a safe integer, got ${scale}`);
  }
}

/**
 * An exact base-10 number: `unscaled * 10^(-scale)` (measure contract section 1).
 *
 * Matches Java's `BigDecimal` scale and rounding rules:
 * - Plain decimal text only (`-?[0-9]+(\.[0-9]+)?`), keeping the scale when formatted.
 * - `add` and `subtract` take the larger scale; `multiply` adds the scales.
 * - `divide` always names a scale and `RoundingMode`; `divideExact` succeeds only when the quotient
 *   terminates in base 10.
 * - `compareTo` and `equals` are numeric (`2.0` equals `2.00`).
 */
export class Decimal {
  static readonly ZERO: Decimal = new Decimal(0n, 0);
  static readonly ONE: Decimal = new Decimal(1n, 0);

  readonly #unscaled: bigint;
  readonly #scale: number;

  private constructor(unscaled: bigint, scale: number) {
    this.#unscaled = unscaled;
    this.#scale = scale;
  }

  /** Returns zero at scale `0`. */
  static zero(): Decimal {
    return Decimal.ZERO;
  }

  /** Returns `unscaled * 10^(-scale)`: `Decimal.fromUnscaled(314n, 2)` is `3.14`. */
  static fromUnscaled(unscaled: bigint, scale: number): Decimal {
    assertValidScale(scale);
    if (unscaled === 0n && scale === 0) {
      return Decimal.ZERO;
    }
    return new Decimal(unscaled, scale);
  }

  /** Returns an integer `n` at scale `0`. */
  static fromInt(n: number | bigint): Decimal {
    if (typeof n === "bigint") {
      return n === 0n ? Decimal.ZERO : new Decimal(n, 0);
    }
    if (!Number.isSafeInteger(n)) {
      throw new RangeError(`Decimal.fromInt requires a safe integer, got ${n}`);
    }
    return n === 0 ? Decimal.ZERO : new Decimal(BigInt(n), 0);
  }

  /**
   * Parses plain decimal text (`-?[0-9]+(\.[0-9]+)?`), keeping its scale and dropping leading
   * zeros. Rejects exponents, `+`, grouping, whitespace, and non-ASCII digits.
   */
  static parse(text: string): Result<Decimal, MeasureError> {
    if (!PLAIN_DECIMAL_RE.test(text)) {
      return err(measureError(CODE_DECIMAL_INVALID, "not a plain decimal number"));
    }
    const negative = text.startsWith("-");
    const start = negative ? 1 : 0;
    const dotIdx = text.indexOf(".");
    let scale: number;
    let digits: string;
    if (dotIdx === -1) {
      scale = 0;
      digits = text.slice(start);
    } else {
      scale = text.length - dotIdx - 1;
      digits = text.slice(start, dotIdx) + text.slice(dotIdx + 1);
    }
    const mag = BigInt(digits);
    const unscaled = negative && mag !== 0n ? -mag : mag;
    if (unscaled === 0n && scale === 0) {
      return ok(Decimal.ZERO);
    }
    return ok(new Decimal(unscaled, scale));
  }

  /** Parses plain decimal text for constants; throws on invalid text. */
  static mustParse(text: string): Decimal {
    const r = Decimal.parse(text);
    if (!r.ok) {
      throw new Error(`${r.error.code}: ${r.error.message} (${JSON.stringify(text)})`);
    }
    return r.value;
  }

  /**
   * Strictly parses a JSON wire value: must be a JSON string (never a JSON number) containing plain
   * decimal text.
   */
  static fromJson(raw: unknown): Result<Decimal, MeasureError> {
    if (typeof raw !== "string") {
      return err(measureError(CODE_DECIMAL_INVALID, "decimal wire value must be a JSON string"));
    }
    return Decimal.parse(raw);
  }

  /** The unscaled integer (`3132.40` has unscaled `313240n` at scale `2`). */
  get unscaled(): bigint {
    return this.#unscaled;
  }

  /** The number of digits after the decimal point (may be negative). */
  get scale(): number {
    return this.#scale;
  }

  /** Returns `-1`, `0`, or `1`. */
  signum(): -1 | 0 | 1 {
    if (this.#unscaled < 0n) return -1;
    if (this.#unscaled > 0n) return 1;
    return 0;
  }

  /** Reports whether this decimal is zero at any scale. */
  isZero(): boolean {
    return this.#unscaled === 0n;
  }

  /** Returns `-this` at the same scale. */
  negate(): Decimal {
    if (this.#unscaled === 0n) return this;
    return new Decimal(-this.#unscaled, this.#scale);
  }

  /** Returns `|this|` at the same scale. */
  abs(): Decimal {
    if (this.#unscaled >= 0n) return this;
    return new Decimal(-this.#unscaled, this.#scale);
  }

  /** Returns `this + other` at the larger scale. */
  add(other: Decimal): Decimal {
    const [a, b, scale] = align(this, other);
    return new Decimal(a + b, scale);
  }

  /** Returns `this - other` at the larger scale. */
  subtract(other: Decimal): Decimal {
    const [a, b, scale] = align(this, other);
    return new Decimal(a - b, scale);
  }

  /** Returns `this * other` exactly; the scales add. */
  multiply(other: Decimal): Decimal {
    return new Decimal(this.#unscaled * other.#unscaled, this.#scale + other.#scale);
  }

  /** Returns `this` at `scale`: a larger scale appends zeros; a smaller scale rounds with `mode`. */
  round(scale: number, mode: RoundingMode): Decimal {
    assertValidScale(scale);
    if (scale === this.#scale) {
      return this;
    }
    if (scale > this.#scale) {
      const diff = scale - this.#scale;
      return new Decimal(this.#unscaled * pow10(diff), scale);
    }
    const diff = this.#scale - scale;
    return new Decimal(divRound(this.#unscaled, pow10(diff), mode), scale);
  }

  /**
   * Returns `this / other` at `scale`, rounded with `mode`.
   * Returns `DIVISION_BY_ZERO` when `other` is zero.
   */
  divide(other: Decimal, scale: number, mode: RoundingMode): Result<Decimal, MeasureError> {
    assertValidScale(scale);
    if (other.isZero()) {
      return err(measureError(CODE_DIVISION_BY_ZERO, "division by zero"));
    }
    const exp = scale + other.#scale - this.#scale;
    let num: bigint;
    let den: bigint;
    if (exp >= 0) {
      num = this.#unscaled * pow10(exp);
      den = other.#unscaled;
    } else {
      num = this.#unscaled;
      den = other.#unscaled * pow10(-exp);
    }
    return ok(new Decimal(divRound(num, den, mode), scale));
  }

  /**
   * Returns `this / other` without rounding, with the smallest scale (at least `0`) that holds
   * the quotient.
   *
   * Returns `DIVISION_BY_ZERO` when `other` is zero, or `CONVERSION_INEXACT` when the quotient does
   * not terminate in base 10.
   */
  divideExact(other: Decimal): Result<Decimal, MeasureError> {
    if (other.isZero()) {
      return err(measureError(CODE_DIVISION_BY_ZERO, "division by zero"));
    }
    if (this.isZero()) {
      return ok(Decimal.ZERO);
    }
    const exp = other.#scale - this.#scale;
    let num: bigint;
    let den: bigint;
    if (exp >= 0) {
      num = this.#unscaled * pow10(exp);
      den = other.#unscaled;
    } else {
      num = this.#unscaled;
      den = other.#unscaled * pow10(-exp);
    }
    const g = gcd(absBigInt(num), absBigInt(den));
    num /= g;
    den /= g;
    if (den < 0n) {
      num = -num;
      den = -den;
    }
    let rest = den;
    let twos = 0;
    while ((rest & 1n) === 0n) {
      rest >>= 1n;
      twos++;
    }
    let fives = 0;
    while (rest % 5n === 0n) {
      rest /= 5n;
      fives++;
    }
    if (rest !== 1n) {
      return err(
        measureError(CODE_CONVERSION_INEXACT, "the exact result does not terminate"),
      );
    }
    const scale = Math.max(twos, fives);
    const unscaled = (num * pow10(scale)) / den;
    return ok(new Decimal(unscaled, scale));
  }

  /** Compares numerically (`2.0` equals `2.00`): returns `-1`, `0`, or `1`. */
  compareTo(other: Decimal): -1 | 0 | 1 {
    const [a, b] = align(this, other);
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }

  /** Reports numeric equality (`2.0` equals `2.00`). */
  equals(other: Decimal): boolean {
    return this.compareTo(other) === 0;
  }

  /** Formats as plain decimal text, preserving scale (`3132.40`, `0.0`, never exponential). */
  toString(): string {
    if (this.#scale <= 0) {
      if (this.#unscaled === 0n) {
        return "0";
      }
      if (this.#scale === 0) {
        return this.#unscaled.toString();
      }
      return this.#unscaled.toString() + "0".repeat(-this.#scale);
    }
    const negative = this.#unscaled < 0n;
    let digits = (negative ? -this.#unscaled : this.#unscaled).toString();
    if (digits.length <= this.#scale) {
      digits = "0".repeat(this.#scale - digits.length + 1) + digits;
    }
    const split = digits.length - this.#scale;
    const prefix = negative ? "-" : "";
    return `${prefix}${digits.slice(0, split)}.${digits.slice(split)}`;
  }

  /** Serialises as plain decimal string (never a JSON number). */
  toJSON(): string {
    return this.toString();
  }
}

function align(a: Decimal, b: Decimal): [bigint, bigint, number] {
  if (a.scale === b.scale) {
    return [a.unscaled, b.unscaled, a.scale];
  }
  if (a.scale < b.scale) {
    return [a.unscaled * pow10(b.scale - a.scale), b.unscaled, b.scale];
  }
  return [a.unscaled, b.unscaled * pow10(a.scale - b.scale), a.scale];
}
