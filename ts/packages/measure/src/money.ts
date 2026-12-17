import { err, ok, type Instant, type Result } from "@seroni/core";
import { Currency } from "./currency.ts";
import { Decimal } from "./decimal.ts";
import {
  CODE_ALLOCATION_INVALID,
  CODE_CURRENCY_MISMATCH,
  CODE_CURRENCY_UNKNOWN,
  CODE_DECIMAL_INVALID,
  CODE_RATE_INVALID,
  CODE_SUM_EMPTY,
  measureError,
  type MeasureError,
} from "./error.ts";
import { RoundingMode } from "./rounding.ts";

/** Wire JSON representation of a `Money` value (measure contract section 5). */
export interface MoneyJson {
  readonly amount: string;
  readonly currency: string;
}

/**
 * An exact `Decimal` amount in one `Currency` (measure contract section 2.2).
 *
 * Precision is kept across arithmetic; no operation rounds unless asked.
 * Equality (`equals`) is numeric on the amount and exact on the currency (`10.0 ZAR` equals `10.00 ZAR`).
 */
export class Money {
  readonly #amount: Decimal;
  readonly #currency: Currency;

  private constructor(amount: Decimal, currency: Currency) {
    this.#amount = amount;
    this.#currency = currency;
  }

  /** Creates a money value from a decimal amount and currency. */
  static of(amount: Decimal, currency: Currency): Money {
    return new Money(amount, currency);
  }

  /** Parses plain decimal text and an ISO 4217 currency code. */
  static parse(amount: string, currency: string): Result<Money, MeasureError> {
    const a = Decimal.parse(amount);
    if (!a.ok) return a;
    const c = Currency.of(currency);
    if (!c.ok) return c;
    return ok(new Money(a.value, c.value));
  }

  /** Parses plain decimal text and a currency code for constants; throws on invalid input. */
  static mustParse(amount: string, currency: string): Money {
    const r = Money.parse(amount, currency);
    if (!r.ok) {
      throw new Error(`${r.error.code}: ${r.error.message} (${JSON.stringify(amount)}, ${JSON.stringify(currency)})`);
    }
    return r.value;
  }

  /** Returns zero in `currency` at its minor-unit scale. */
  static zero(currency: Currency): Money {
    return new Money(Decimal.fromUnscaled(0n, currency.minorUnits), currency);
  }

  /**
   * Sums a non-empty list of money values in one currency.
   * Returns `SUM_EMPTY` for an empty list, or `CURRENCY_MISMATCH` if currencies differ.
   */
  static sum(values: readonly Money[]): Result<Money, MeasureError> {
    const first = values[0];
    if (first === undefined) {
      return err(measureError(CODE_SUM_EMPTY, "the sum of no amounts has no currency"));
    }
    let total = first;
    for (let i = 1; i < values.length; i++) {
      const item = values[i];
      if (item === undefined) continue;
      const next = total.plus(item);
      if (!next.ok) return next;
      total = next.value;
    }
    return ok(total);
  }

  /**
   * Strictly parses wire JSON `{"amount": "3132.48", "currency": "ZAR"}`.
   * Both members are required, no unknown members are allowed, and `amount` must be a JSON string.
   */
  static fromJson(raw: unknown): Result<Money, MeasureError> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return err(measureError(CODE_DECIMAL_INVALID, "money wire value must be a JSON object"));
    }
    const obj = raw as Record<string, unknown>;
    const keys = Object.keys(obj);
    for (const k of keys) {
      if (k !== "amount" && k !== "currency") {
        return err(measureError(CODE_DECIMAL_INVALID, `unknown money property: ${k}`));
      }
    }
    if (!Object.prototype.hasOwnProperty.call(obj, "amount") || typeof obj["amount"] !== "string") {
      return err(measureError(CODE_DECIMAL_INVALID, "money amount must be a plain decimal string"));
    }
    if (!Object.prototype.hasOwnProperty.call(obj, "currency") || typeof obj["currency"] !== "string") {
      return err(measureError(CODE_CURRENCY_UNKNOWN, "money currency must be an ISO 4217 code string"));
    }
    return Money.parse(obj["amount"], obj["currency"]);
  }

  /** The exact amount. */
  get amount(): Decimal {
    return this.#amount;
  }

  /** The currency. */
  get currency(): Currency {
    return this.#currency;
  }

  /** Reports whether the amount is zero. */
  isZero(): boolean {
    return this.#amount.isZero();
  }

  /** Returns the sign of the amount (`-1`, `0`, or `1`). */
  signum(): -1 | 0 | 1 {
    return this.#amount.signum();
  }

  #checkSame(other: Money): Result<void, MeasureError> {
    if (!this.#currency.equals(other.#currency)) {
      return err(measureError(CODE_CURRENCY_MISMATCH, "the currencies differ"));
    }
    return ok(undefined);
  }

  /** Returns `this + other` at the larger scale, or `CURRENCY_MISMATCH`. */
  plus(other: Money): Result<Money, MeasureError> {
    const check = this.#checkSame(other);
    if (!check.ok) return check;
    return ok(new Money(this.#amount.add(other.#amount), this.#currency));
  }

  /** Returns `this - other` at the larger scale, or `CURRENCY_MISMATCH`. */
  minus(other: Money): Result<Money, MeasureError> {
    const check = this.#checkSame(other);
    if (!check.ok) return check;
    return ok(new Money(this.#amount.subtract(other.#amount), this.#currency));
  }

  /** Returns `-this`. */
  negate(): Money {
    return new Money(this.#amount.negate(), this.#currency);
  }

  /** Returns `|this|`. */
  abs(): Money {
    return new Money(this.#amount.abs(), this.#currency);
  }

  /** Returns `this * factor`, unrounded (scales add). */
  times(factor: Decimal): Money {
    return new Money(this.#amount.multiply(factor), this.#currency);
  }

  /** Compares two amounts of the same currency (`-1`, `0`, or `1`), or `CURRENCY_MISMATCH`. */
  compareTo(other: Money): Result<-1 | 0 | 1, MeasureError> {
    const check = this.#checkSame(other);
    if (!check.ok) return check;
    return ok(this.#amount.compareTo(other.#amount));
  }

  /** Reports numeric equality on the amount and exact equality on the currency. */
  equals(other: Money): boolean {
    return this.#currency.equals(other.#currency) && this.#amount.equals(other.#amount);
  }

  /** Rounds `this` to its currency's minor units using `mode`. */
  round(mode: RoundingMode): Money {
    return this.roundTo(this.#currency.minorUnits, mode);
  }

  /** Rounds `this` to `scale` using `mode`. */
  roundTo(scale: number, mode: RoundingMode): Money {
    return new Money(this.#amount.round(scale, mode), this.#currency);
  }

  /**
   * Splits `this` into parts proportional to non-negative `ratios` (at least one non-zero).
   *
   * The amount is first rounded to the currency's minor units with `mode`; each part is
   * `floor(amount * ratio / total)` in minor units; leftover minor units go one each, in order,
   * to the parts with a non-zero ratio. A negative amount is allocated on its absolute value and
   * every part negated.
   */
  allocate(ratios: readonly Decimal[], mode: RoundingMode): Result<readonly Money[], MeasureError> {
    if (ratios.length === 0) {
      return err(measureError(CODE_ALLOCATION_INVALID, "no ratios"));
    }
    let total = Decimal.ZERO;
    for (const r of ratios) {
      if (r.signum() < 0) {
        return err(measureError(CODE_ALLOCATION_INVALID, "a ratio is negative"));
      }
      total = total.add(r);
    }
    if (total.isZero()) {
      return err(measureError(CODE_ALLOCATION_INVALID, "every ratio is zero"));
    }
    const scale = this.#currency.minorUnits;
    const rounded = this.#amount.round(scale, mode);
    const negative = rounded.signum() < 0;
    const units = Decimal.fromUnscaled(rounded.abs().unscaled, 0);
    const parts: bigint[] = [];
    let given = 0n;
    for (const r of ratios) {
      const p = units.multiply(r).divide(total, 0, RoundingMode.FLOOR);
      if (!p.ok) return p;
      const u = p.value.unscaled;
      given += u;
      parts.push(u);
    }
    let leftover = units.unscaled - given;
    for (let i = 0; i < parts.length && leftover > 0n; i++) {
      const r = ratios[i];
      const part = parts[i];
      if (r !== undefined && part !== undefined && r.signum() > 0) {
        parts[i] = part + 1n;
        leftover -= 1n;
      }
    }
    const out: Money[] = parts.map((p) => {
      const amt = Decimal.fromUnscaled(negative && p !== 0n ? -p : p, scale);
      return new Money(amt, this.#currency);
    });
    return ok(out);
  }

  /** Formats as `"<amount> <currency>"` (for example `"3132.48 ZAR"`). */
  toString(): string {
    return `${this.#amount.toString()} ${this.#currency.code}`;
  }

  /** Serialises as `{"amount": "3132.48", "currency": "ZAR"}`. */
  toJSON(): MoneyJson {
    return {
      amount: this.#amount.toString(),
      currency: this.#currency.code,
    };
  }
}

/**
 * An exchange rate from one currency to another as of an instant (measure contract section 2.3).
 */
export class ExchangeRate {
  readonly #from: Currency;
  readonly #to: Currency;
  readonly #rate: Decimal;
  readonly #asOf: Instant;

  private constructor(from: Currency, to: Currency, rate: Decimal, asOf: Instant) {
    this.#from = from;
    this.#to = to;
    this.#rate = rate;
    this.#asOf = asOf;
  }

  /**
   * Creates an exchange rate (`units of to` per `1 unit of from`).
   * Returns `RATE_INVALID` when `rate <= 0`. `from.equals(to)` is allowed.
   */
  static of(
    from: Currency,
    to: Currency,
    rate: Decimal,
    asOf: Instant,
  ): Result<ExchangeRate, MeasureError> {
    if (rate.signum() <= 0) {
      return err(
        measureError(CODE_RATE_INVALID, "the exchange rate must be greater than zero"),
      );
    }
    return ok(new ExchangeRate(from, to, rate, asOf));
  }

  /** Source currency. */
  get from(): Currency {
    return this.#from;
  }

  /** Target currency. */
  get to(): Currency {
    return this.#to;
  }

  /** Positive rate multiplier. */
  get rate(): Decimal {
    return this.#rate;
  }

  /** Instant when the rate was valid. */
  get asOf(): Instant {
    return this.#asOf;
  }

  /**
   * Converts `money` to the target currency, rounded to its minor units with `mode`.
   * Returns `CURRENCY_MISMATCH` if `money.currency` is not `this.from`.
   */
  convert(money: Money, mode: RoundingMode): Result<Money, MeasureError> {
    if (!money.currency.equals(this.#from)) {
      return err(
        measureError(CODE_CURRENCY_MISMATCH, "the amount is not in the rate's source currency"),
      );
    }
    return ok(Money.of(money.amount.multiply(this.#rate), this.#to).round(mode));
  }

  /** Reports equality on currencies, numeric rate, and `asOf`. */
  equals(other: ExchangeRate): boolean {
    return (
      this.#from.equals(other.#from) &&
      this.#to.equals(other.#to) &&
      this.#rate.equals(other.#rate) &&
      this.#asOf === other.#asOf
    );
  }
}
