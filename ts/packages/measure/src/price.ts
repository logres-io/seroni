import { err, ok, type Result } from "@seroni/core";
import { Decimal } from "./decimal.ts";
import {
  CODE_DECIMAL_INVALID,
  CODE_DIMENSION_MISMATCH,
  CODE_NO_CONVERSION,
  CODE_RATE_INVALID,
  CODE_TEMPERATURE_NOT_ADDITIVE,
  CODE_UNIT_UNKNOWN,
  measureError,
  type MeasureError,
} from "./error.ts";
import { Money, type MoneyJson } from "./money.ts";
import { Quantity } from "./quantity.ts";
import type { RoundingMode } from "./rounding.ts";
import { Dimension, Unit } from "./unit.ts";

/** Wire JSON representation of a `UnitPrice` value (measure contract section 5). */
export interface UnitPriceJson {
  readonly price: MoneyJson;
  readonly per: string;
}

/**
 * A price per unit (for example `0.40 ZAR` per `KGM`; measure contract section 4).
 *
 * The unit cannot be a packaging unit (`NO_CONVERSION`) or a temperature unit
 * (`TEMPERATURE_NOT_ADDITIVE`).
 */
export class UnitPrice {
  readonly #price: Money;
  readonly #per: Unit;

  private constructor(price: Money, per: Unit) {
    this.#price = price;
    this.#per = per;
  }

  /**
   * Creates a unit price for `per`.
   * Fails with `NO_CONVERSION` for packaging units and `TEMPERATURE_NOT_ADDITIVE` for temperature
   * units.
   */
  static of(price: Money, per: Unit): Result<UnitPrice, MeasureError> {
    if (per.isPackaging()) {
      return err(
        measureError(CODE_NO_CONVERSION, "a price per packaging unit has no conversion"),
      );
    }
    if (per.dimension === Dimension.TEMPERATURE) {
      return err(
        measureError(
          CODE_TEMPERATURE_NOT_ADDITIVE,
          "a price per temperature unit is meaningless",
        ),
      );
    }
    return ok(new UnitPrice(price, per));
  }

  /**
   * Strictly parses wire JSON `{"price": {"amount": "0.40", "currency": "ZAR"}, "per": "KGM"}`.
   * Applies constructor validation and rejects unknown or missing members.
   */
  static fromJson(raw: unknown): Result<UnitPrice, MeasureError> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return err(measureError(CODE_DECIMAL_INVALID, "unitPrice wire value must be a JSON object"));
    }
    const obj = raw as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (k !== "price" && k !== "per") {
        return err(measureError(CODE_DECIMAL_INVALID, `unknown unitPrice property: ${k}`));
      }
    }
    if (!Object.prototype.hasOwnProperty.call(obj, "price")) {
      return err(measureError(CODE_DECIMAL_INVALID, "unitPrice price is required"));
    }
    const price = Money.fromJson(obj["price"]);
    if (!price.ok) return price;
    if (!Object.prototype.hasOwnProperty.call(obj, "per") || typeof obj["per"] !== "string") {
      return err(measureError(CODE_UNIT_UNKNOWN, "unitPrice per must be a unit code or alias string"));
    }
    const per = Unit.parse(obj["per"]);
    if (!per.ok) return per;
    return UnitPrice.of(price.value, per.value);
  }

  /** Price of one unit. */
  get price(): Money {
    return this.#price;
  }

  /** Unit the price is expressed per. */
  get per(): Unit {
    return this.#per;
  }

  /**
   * Prices `quantity`: converts `quantity` to `this.per` and multiplies by `this.price` in one
   * exact rational computation, rounded once to `scale` with `mode`.
   */
  times(quantity: Quantity, scale: number, mode: RoundingMode): Result<Money, MeasureError> {
    const frac = quantity._fractionIn(this.#per);
    if (!frac.ok) return frac;
    const v = frac.value.times(this.#price.amount).round(scale, mode);
    if (!v.ok) return v;
    return ok(Money.of(v.value, this.#price.currency));
  }

  /**
   * Prices `quantity` without rounding: converts `quantity` to `this.per` exactly (may fail with
   * `CONVERSION_INEXACT`) and multiplies by `this.price`.
   */
  timesExact(quantity: Quantity): Result<Money, MeasureError> {
    const converted = quantity.toExact(this.#per);
    if (!converted.ok) return converted;
    return ok(this.#price.times(converted.value.value));
  }

  /** Reports equality on price and unit. */
  equals(other: UnitPrice): boolean {
    return this.#per.equals(other.#per) && this.#price.equals(other.#price);
  }

  /** Formats as `"<price>/<per>"` (for example `"0.40 ZAR/KGM"`). */
  toString(): string {
    return `${this.#price.toString()}/${this.#per.code}`;
  }

  /** Serialises as `{"price": {"amount": "0.40", "currency": "ZAR"}, "per": "KGM"}`. */
  toJSON(): UnitPriceJson {
    return {
      price: this.#price.toJSON(),
      per: this.#per.code,
    };
  }
}

/**
 * Carrier volumetric density factor held as an exact ratio of `kg / m³` (measure contract section 4).
 */
export class DensityFactor {
  readonly #num: Decimal;
  readonly #den: Decimal;

  private constructor(num: Decimal, den: Decimal) {
    this.#num = num;
    this.#den = den;
  }

  static #create(num: Decimal, den: Decimal): Result<DensityFactor, MeasureError> {
    if (num.signum() <= 0 || den.signum() <= 0) {
      return err(
        measureError(CODE_RATE_INVALID, "the density factor must be greater than zero"),
      );
    }
    return ok(new DensityFactor(num, den));
  }

  /** Factor expressed as kilograms per cubic metre (for example `167` for air, `333` for road). */
  static kgPerCubicMetre(kg: Decimal): Result<DensityFactor, MeasureError> {
    return DensityFactor.#create(kg, Decimal.ONE);
  }

  /** Factor expressed as cubic centimetres per kilogram (for example `6000`). */
  static divisor(cubicCentimetresPerKg: Decimal): Result<DensityFactor, MeasureError> {
    return DensityFactor.#create(Decimal.fromInt(1_000_000), cubicCentimetresPerKg);
  }

  /** @internal */
  get _num(): Decimal {
    return this.#num;
  }

  /** @internal */
  get _den(): Decimal {
    return this.#den;
  }
}

/**
 * Returns the larger of actual mass and volumetric mass (`volume * factor`) in `KGM`, computed
 * exactly and rounded once to `scale` with `mode` (measure contract section 4).
 *
 * `actual` must be a mass unit and `volume` must be a volume unit, else `DIMENSION_MISMATCH`.
 */
export function chargeableWeight(
  actual: Quantity,
  volume: Quantity,
  factor: DensityFactor,
  scale: number,
  mode: RoundingMode,
): Result<Quantity, MeasureError> {
  if (actual.unit.dimension !== Dimension.MASS) {
    return err(measureError(CODE_DIMENSION_MISMATCH, "the actual weight must be a mass"));
  }
  if (volume.unit.dimension !== Dimension.VOLUME) {
    return err(measureError(CODE_DIMENSION_MISMATCH, "the volume must be a volume"));
  }
  const actualKg = actual._fractionIn(Unit.KGM);
  if (!actualKg.ok) return actualKg;
  const cubicMetres = volume._fractionIn(Unit.MTQ);
  if (!cubicMetres.ok) return cubicMetres;
  const volumeKg = cubicMetres.value.times(factor._num).dividedBy(factor._den);
  const larger = actualKg.value.compareTo(volumeKg) >= 0 ? actualKg.value : volumeKg;
  const v = larger.round(scale, mode);
  if (!v.ok) return v;
  return ok(Quantity.of(v.value, Unit.KGM));
}
