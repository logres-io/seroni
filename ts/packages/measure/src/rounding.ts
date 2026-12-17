import { err, ok, type Result } from "@seroni/core";
import { CODE_DECIMAL_INVALID, measureError, type MeasureError } from "./error.ts";

/**
 * How a value is rounded when digits are dropped (measure contract section 1).
 *
 * Matches Java's `java.math.RoundingMode` (excluding `UNNECESSARY`).
 */
export const RoundingMode = {
  /** Rounds away from zero. */
  UP: "UP",
  /** Rounds toward zero (truncates). */
  DOWN: "DOWN",
  /** Rounds toward positive infinity. */
  CEILING: "CEILING",
  /** Rounds toward negative infinity. */
  FLOOR: "FLOOR",
  /** Rounds to nearest neighbour, and away from zero on a tie. */
  HALF_UP: "HALF_UP",
  /** Rounds to nearest neighbour, and toward zero on a tie. */
  HALF_DOWN: "HALF_DOWN",
  /** Rounds to nearest neighbour, and to the even neighbour on a tie. */
  HALF_EVEN: "HALF_EVEN",
} as const;

export type RoundingMode = (typeof RoundingMode)[keyof typeof RoundingMode];

/** Parses a canonical contract rounding mode name (for example `"HALF_EVEN"`). */
export function parseRoundingMode(text: string): Result<RoundingMode, MeasureError> {
  switch (text) {
    case RoundingMode.UP:
    case RoundingMode.DOWN:
    case RoundingMode.CEILING:
    case RoundingMode.FLOOR:
    case RoundingMode.HALF_UP:
    case RoundingMode.HALF_DOWN:
    case RoundingMode.HALF_EVEN:
      return ok(text);
    default:
      return err(measureError(CODE_DECIMAL_INVALID, "unknown rounding mode"));
  }
}

/**
 * Returns `num / den` rounded to an integer with `mode`.
 * Caller must ensure `den !== 0n`.
 */
export function divRound(num: bigint, den: bigint, mode: RoundingMode): bigint {
  const q = num / den;
  const r = num % den;
  if (r === 0n) {
    return q;
  }
  const negative = (num < 0n) !== (den < 0n);
  let away: boolean;
  switch (mode) {
    case RoundingMode.UP:
      away = true;
      break;
    case RoundingMode.DOWN:
      away = false;
      break;
    case RoundingMode.CEILING:
      away = !negative;
      break;
    case RoundingMode.FLOOR:
      away = negative;
      break;
    case RoundingMode.HALF_UP:
    case RoundingMode.HALF_DOWN:
    case RoundingMode.HALF_EVEN: {
      const absR = r < 0n ? -r : r;
      const absDen = den < 0n ? -den : den;
      const twice = absR << 1n;
      if (twice > absDen) {
        away = true;
      } else if (twice < absDen) {
        away = false;
      } else if (mode === RoundingMode.HALF_UP) {
        away = true;
      } else if (mode === RoundingMode.HALF_DOWN) {
        away = false;
      } else {
        away = (q & 1n) !== 0n;
      }
      break;
    }
  }
  if (!away) {
    return q;
  }
  return negative ? q - 1n : q + 1n;
}
