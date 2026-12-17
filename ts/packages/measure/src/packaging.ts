import { err, ok, type Result } from "@seroni/core";
import { Decimal } from "./decimal.ts";
import {
  CODE_PACKAGING_INVALID,
  CODE_UNIT_NOT_IN_PACKAGING,
  measureError,
  type MeasureError,
} from "./error.ts";
import { Fraction, Quantity } from "./quantity.ts";
import { RoundingMode } from "./rounding.ts";
import { Dimension, type Unit } from "./unit.ts";

/**
 * Packaging hierarchy for one product (measure contract section 3.3),
 * for example `Packaging.of(Unit.C62)` -> `.level(Unit.XCT, 24)` -> `.level(Unit.XPX, 40)`.
 */
export class Packaging {
  readonly #levels: readonly Unit[];
  readonly #per: readonly bigint[];

  private constructor(levels: readonly Unit[], per: readonly bigint[]) {
    this.#levels = Object.freeze([...levels]);
    this.#per = Object.freeze([...per]);
  }

  /**
   * Starts a packaging hierarchy at its smallest handling unit (must be a count or mass unit).
   * Returns `PACKAGING_INVALID` for any other dimension.
   */
  static of(first: Unit): Result<Packaging, MeasureError> {
    if (first.dimension !== Dimension.COUNT && first.dimension !== Dimension.MASS) {
      return err(
        measureError(CODE_PACKAGING_INVALID, "the first unit must be a count or mass unit"),
      );
    }
    return ok(new Packaging([first], [1n]));
  }

  /**
   * Returns a new immutable packaging with an additional level above the current highest level.
   *
   * `unit` must be a packaging unit not already in this packaging, and `count` must be a positive
   * integer (`>= 1`). Otherwise returns `PACKAGING_INVALID`.
   */
  level(unit: Unit, count: number | bigint): Result<Packaging, MeasureError> {
    if (!unit.isPackaging()) {
      return err(
        measureError(
          CODE_PACKAGING_INVALID,
          "a level above the first must be a packaging unit",
        ),
      );
    }
    if (this.#levels.some((u) => u.equals(unit))) {
      return err(measureError(CODE_PACKAGING_INVALID, "a unit is used twice"));
    }
    let countBig: bigint;
    if (typeof count === "bigint") {
      countBig = count;
    } else if (Number.isSafeInteger(count)) {
      countBig = BigInt(count);
    } else {
      return err(
        measureError(
          CODE_PACKAGING_INVALID,
          "a level holds a positive integer number of the level below",
        ),
      );
    }
    if (countBig <= 0n) {
      return err(
        measureError(
          CODE_PACKAGING_INVALID,
          "a level holds a positive number of the level below",
        ),
      );
    }
    return ok(new Packaging([...this.#levels, unit], [...this.#per, countBig]));
  }

  /** Levels from smallest to largest. */
  get levels(): readonly Unit[] {
    return this.#levels;
  }

  #size(levelIdx: number): Decimal {
    let n = 1n;
    for (let i = 1; i <= levelIdx; i++) {
      const factor = this.#per[i];
      if (factor !== undefined) {
        n *= factor;
      }
    }
    return Decimal.fromUnscaled(n, 0);
  }

  #index(unit: Unit): Result<number, MeasureError> {
    const idx = this.#levels.findIndex((u) => u.equals(unit));
    if (idx === -1) {
      return err(
        measureError(CODE_UNIT_NOT_IN_PACKAGING, "the unit is not a level of the packaging"),
      );
    }
    return ok(idx);
  }

  #fraction(q: Quantity, to: Unit): Result<Fraction, MeasureError> {
    const from = this.#index(q.unit);
    if (!from.ok) return from;
    const target = this.#index(to);
    if (!target.ok) return target;
    return ok(new Fraction(q.value.multiply(this.#size(from.value)), this.#size(target.value)));
  }

  /** Converts between two levels of this packaging, rounded once to `scale` with `mode`. */
  convert(
    quantity: Quantity,
    to: Unit,
    scale: number,
    mode: RoundingMode,
  ): Result<Quantity, MeasureError> {
    const frac = this.#fraction(quantity, to);
    if (!frac.ok) return frac;
    const v = frac.value.round(scale, mode);
    if (!v.ok) return v;
    return ok(Quantity.of(v.value, to));
  }

  /** Converts between two levels without rounding (`CONVERSION_INEXACT` if non-terminating). */
  convertExact(quantity: Quantity, to: Unit): Result<Quantity, MeasureError> {
    const frac = this.#fraction(quantity, to);
    if (!frac.ok) return frac;
    const v = frac.value.exact();
    if (!v.ok) return v;
    return ok(Quantity.of(v.value, to));
  }

  /**
   * Breaks `quantity` down into whole units from the largest level down, zeros included, leaving
   * any fractional remainder at the smallest level. A negative quantity is broken down on its
   * absolute value and every part negated.
   */
  breakdown(quantity: Quantity): Result<readonly Quantity[], MeasureError> {
    const from = this.#index(quantity.unit);
    if (!from.ok) return from;
    const negative = quantity.value.signum() < 0;
    let rest = quantity.value.abs().multiply(this.#size(from.value));
    if (rest.scale < 0) {
      rest = rest.round(0, RoundingMode.DOWN);
    }
    const out: Quantity[] = [];
    for (let level = this.#levels.length - 1; level >= 1; level--) {
      const sz = this.#size(level);
      const wholeRes = rest.divide(sz, 0, RoundingMode.FLOOR);
      if (!wholeRes.ok) return wholeRes;
      const whole = wholeRes.value;
      rest = rest.subtract(whole.multiply(sz));
      const unit = this.#levels[level];
      if (unit !== undefined) {
        out.push(Quantity.of(negative ? whole.negate() : whole, unit));
      }
    }
    const baseUnit = this.#levels[0];
    if (baseUnit !== undefined) {
      out.push(Quantity.of(negative ? rest.negate() : rest, baseUnit));
    }
    return ok(out);
  }
}
