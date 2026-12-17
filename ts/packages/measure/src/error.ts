import { ErrorKind, type FieldError, type ServiceError } from "@seroni/core";

/** Text is not a plain decimal number. */
export const CODE_DECIMAL_INVALID = "DECIMAL_INVALID" as const;
/** Division by zero. */
export const CODE_DIVISION_BY_ZERO = "DIVISION_BY_ZERO" as const;
/** Exact conversion or division does not terminate in base 10. */
export const CODE_CONVERSION_INEXACT = "CONVERSION_INEXACT" as const;
/** Code is not in the ISO 4217 table. */
export const CODE_CURRENCY_UNKNOWN = "CURRENCY_UNKNOWN" as const;
/** Operation combines values of two different currencies. */
export const CODE_CURRENCY_MISMATCH = "CURRENCY_MISMATCH" as const;
/** Sum of an empty list of money values has no currency. */
export const CODE_SUM_EMPTY = "SUM_EMPTY" as const;
/** Allocation ratios are empty, contain a negative, or sum to zero. */
export const CODE_ALLOCATION_INVALID = "ALLOCATION_INVALID" as const;
/** Exchange rate or density factor is not greater than zero. */
export const CODE_RATE_INVALID = "RATE_INVALID" as const;
/** Text is not a known unit code or alias. */
export const CODE_UNIT_UNKNOWN = "UNIT_UNKNOWN" as const;
/** Operation combines units of two different dimensions. */
export const CODE_DIMENSION_MISMATCH = "DIMENSION_MISMATCH" as const;
/** Packaging unit cannot be converted outside a Packaging. */
export const CODE_NO_CONVERSION = "NO_CONVERSION" as const;
/** Temperature cannot be added, subtracted, multiplied, or priced per unit. */
export const CODE_TEMPERATURE_NOT_ADDITIVE = "TEMPERATURE_NOT_ADDITIVE" as const;
/** Unit is not a level of the given Packaging. */
export const CODE_UNIT_NOT_IN_PACKAGING = "UNIT_NOT_IN_PACKAGING" as const;
/** Packaging definition is invalid (bad first unit, non-packaging level, duplicate, or count <= 0). */
export const CODE_PACKAGING_INVALID = "PACKAGING_INVALID" as const;

/** All contract validation error codes (measure contract section 6). */
export const MeasureErrorCode = {
  DECIMAL_INVALID: CODE_DECIMAL_INVALID,
  DIVISION_BY_ZERO: CODE_DIVISION_BY_ZERO,
  CONVERSION_INEXACT: CODE_CONVERSION_INEXACT,
  CURRENCY_UNKNOWN: CODE_CURRENCY_UNKNOWN,
  CURRENCY_MISMATCH: CODE_CURRENCY_MISMATCH,
  SUM_EMPTY: CODE_SUM_EMPTY,
  ALLOCATION_INVALID: CODE_ALLOCATION_INVALID,
  RATE_INVALID: CODE_RATE_INVALID,
  UNIT_UNKNOWN: CODE_UNIT_UNKNOWN,
  DIMENSION_MISMATCH: CODE_DIMENSION_MISMATCH,
  NO_CONVERSION: CODE_NO_CONVERSION,
  TEMPERATURE_NOT_ADDITIVE: CODE_TEMPERATURE_NOT_ADDITIVE,
  UNIT_NOT_IN_PACKAGING: CODE_UNIT_NOT_IN_PACKAGING,
  PACKAGING_INVALID: CODE_PACKAGING_INVALID,
} as const;

export type MeasureErrorCode = (typeof MeasureErrorCode)[keyof typeof MeasureErrorCode];

const MEASURE_ERROR_CODES: ReadonlySet<string> = new Set(Object.values(MeasureErrorCode));
const EMPTY_DETAILS: Readonly<Record<string, string>> = Object.freeze({});

/**
 * Validation error from decimal, money, currency, unit, quantity, packaging, or pricing operations.
 *
 * Satisfies both `@seroni/core` `ServiceError` (HTTP 400 Bad Request, `ErrorKind.VALIDATION`)
 * and `FieldError`.
 */
export interface MeasureError extends ServiceError, FieldError {
  readonly httpStatus: 400;
  readonly code: MeasureErrorCode;
  readonly message: string;
  readonly details: Readonly<Record<string, string>>;
  readonly kind: typeof ErrorKind.VALIDATION;
}

/** Creates a validation `MeasureError` with HTTP status 400. */
export function measureError(code: MeasureErrorCode, message: string): MeasureError {
  return {
    httpStatus: 400,
    code,
    message,
    details: EMPTY_DETAILS,
    kind: ErrorKind.VALIDATION,
  };
}

/** Type guard for `MeasureError`. */
export function isMeasureError(value: unknown): value is MeasureError {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v["httpStatus"] === 400 &&
    v["kind"] === ErrorKind.VALIDATION &&
    typeof v["code"] === "string" &&
    MEASURE_ERROR_CODES.has(v["code"]) &&
    typeof v["message"] === "string"
  );
}
