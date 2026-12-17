import { err, ok, type Result } from "@seroni/core";
import { ISO4217_CURRENCIES, type CurrencyCode } from "./data/iso4217.ts";
import { CODE_CURRENCY_UNKNOWN, measureError, type MeasureError } from "./error.ts";

export type { CurrencyCode } from "./data/iso4217.ts";

/**
 * An ISO 4217 alphabetic currency code and its minor units (measure contract section 2.1).
 *
 * Instances are singletons from the embedded `conformance/measure/iso4217.json` table.
 */
export class Currency {
  readonly #code: CurrencyCode;
  readonly #minorUnits: number;

  private constructor(code: CurrencyCode, minorUnits: number) {
    this.#code = code;
    this.#minorUnits = minorUnits;
  }

  /** @internal */
  static _fromTable(code: CurrencyCode, minorUnits: number): Currency {
    const c = new Currency(code, minorUnits);
    Object.freeze(c);
    return c;
  }

  /**
   * Looks up a currency by its three-letter uppercase ISO 4217 code (for example `"ZAR"`).
   * Returns `CURRENCY_UNKNOWN` if not in the embedded table.
   */
  static of(code: string): Result<Currency, MeasureError> {
    const found = CURRENCY_BY_CODE.get(code);
    if (found === undefined) {
      return err(measureError(CODE_CURRENCY_UNKNOWN, "unknown currency code"));
    }
    return ok(found);
  }

  /** Looks up a currency for constants; throws on an unknown code. */
  static mustOf(code: string): Currency {
    const r = Currency.of(code);
    if (!r.ok) {
      throw new Error(`${r.error.code}: ${r.error.message} (${JSON.stringify(code)})`);
    }
    return r.value;
  }

  /** Strictly parses a JSON wire value: must be a string ISO 4217 code. */
  static fromJson(raw: unknown): Result<Currency, MeasureError> {
    if (typeof raw !== "string") {
      return err(measureError(CODE_CURRENCY_UNKNOWN, "currency wire value must be a JSON string"));
    }
    return Currency.of(raw);
  }

  /** Returns all built-in currencies in sorted code order. */
  static all(): readonly Currency[] {
    return ALL_CURRENCIES;
  }

  /** Three-letter uppercase ISO 4217 code (for example `"ZAR"`). */
  get code(): CurrencyCode {
    return this.#code;
  }

  /** Number of minor-unit decimal digits (`ZAR` = 2, `JPY` = 0, `BHD` = 3). */
  get minorUnits(): number {
    return this.#minorUnits;
  }

  /** Reports whether two currencies have the same ISO 4217 code. */
  equals(other: Currency): boolean {
    return this.#code === other.#code;
  }

  /** Returns the three-letter uppercase ISO 4217 code. */
  toString(): string {
    return this.#code;
  }

  /** Serialises as the ISO 4217 code string. */
  toJSON(): string {
    return this.#code;
  }
}

const CURRENCY_BY_CODE = new Map<string, Currency>();
const ALL_CURRENCIES_MUT: Currency[] = [];
const CURRENCIES_MAP: Record<string, Currency> = {};

for (const entry of ISO4217_CURRENCIES) {
  const c = Currency._fromTable(entry.code, entry.minorUnits);
  CURRENCY_BY_CODE.set(entry.code, c);
  ALL_CURRENCIES_MUT.push(c);
  CURRENCIES_MAP[entry.code] = c;
}

const ALL_CURRENCIES: readonly Currency[] = Object.freeze(ALL_CURRENCIES_MUT);

/** Every ISO 4217 currency in the embedded table, keyed by its 3-letter uppercase code. */
export const Currencies: Readonly<Record<CurrencyCode, Currency>> = Object.freeze(
  CURRENCIES_MAP as Record<CurrencyCode, Currency>,
);
