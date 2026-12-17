import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { all, instantFromMillis } from "@seroni/core";
import {
  CODE_CONVERSION_INEXACT,
  CODE_CURRENCY_MISMATCH,
  CODE_CURRENCY_UNKNOWN,
  CODE_DECIMAL_INVALID,
  CODE_DIMENSION_MISMATCH,
  CODE_DIVISION_BY_ZERO,
  CODE_NO_CONVERSION,
  CODE_PACKAGING_INVALID,
  CODE_RATE_INVALID,
  CODE_TEMPERATURE_NOT_ADDITIVE,
  CODE_UNIT_NOT_IN_PACKAGING,
  CODE_UNIT_UNKNOWN,
  CURRENCY_JSON_SCHEMA,
  Currencies,
  Currency,
  DECIMAL_JSON_SCHEMA,
  Decimal,
  DensityFactor,
  Dimension,
  ExchangeRate,
  MONEY_JSON_SCHEMA,
  Money,
  Packaging,
  QUANTITY_JSON_SCHEMA,
  Quantity,
  RoundingMode,
  UNIT_JSON_SCHEMA,
  UNIT_PRICE_JSON_SCHEMA,
  Unit,
  UnitPrice,
  UnitRegistry,
  chargeableWeight,
  isMeasureError,
  parseRoundingMode,
} from "../src/index.ts";

describe("Decimal edge cases", () => {
  it("handles negative scales, zero normalization, and arbitrary precision", () => {
    const rounded = Decimal.mustParse("1250").round(-2, RoundingMode.HALF_EVEN);
    assert.equal(rounded.scale, -2);
    assert.equal(rounded.toString(), "1200");

    const zeroNeg = Decimal.fromUnscaled(0n, -3);
    assert.equal(zeroNeg.isZero(), true);
    assert.equal(zeroNeg.toString(), "0");

    const huge = Decimal.mustParse("9999999999999999999999999999999999999999.12345678901234567890");
    const doubled = huge.add(huge);
    assert.equal(
      doubled.toString(),
      "19999999999999999999999999999999999999998.24691357802469135780",
    );

    assert.equal(Decimal.fromInt(42).toString(), "42");
    assert.equal(Decimal.fromInt(42n).toString(), "42");
    assert.equal(Decimal.zero().toString(), "0");
    assert.equal(Decimal.mustParse("-1.50").abs().toString(), "1.50");
    assert.equal(Decimal.mustParse("-1.50").negate().toString(), "1.50");
    assert.equal(Decimal.mustParse("0.00").negate().toString(), "0.00");
    assert.equal(Decimal.mustParse("-0.0").signum(), 0);
  });

  it("divideExact returns smallest non-negative scale or contract errors", () => {
    const cases: [string, string, string][] = [
      ["1000", "1", "1000"],
      ["7831.20", "1000", "7.8312"],
      ["1", "8", "0.125"],
      ["0.0", "3", "0"],
      ["-3", "4", "-0.75"],
      ["10", "4", "2.5"],
      ["1", "0.5", "2"],
      ["1", "-4", "-0.25"],
    ];
    for (const [a, b, want] of cases) {
      const r = Decimal.mustParse(a).divideExact(Decimal.mustParse(b));
      assert.equal(r.ok, true, `${a}/${b}`);
      assert.equal(r.value.toString(), want, `${a}/${b}`);
    }
    const inexact = Decimal.mustParse("1").divideExact(Decimal.mustParse("3"));
    assert.equal(inexact.ok, false);
    assert.equal(inexact.error.code, CODE_CONVERSION_INEXACT);

    const divZero = Decimal.mustParse("1").divideExact(Decimal.mustParse("0.00"));
    assert.equal(divZero.ok, false);
    assert.equal(divZero.error.code, CODE_DIVISION_BY_ZERO);
  });

  it("parseRoundingMode parses all 7 modes and refuses UNNECESSARY", () => {
    for (const m of Object.values(RoundingMode)) {
      const r = parseRoundingMode(m);
      assert.equal(r.ok, true);
      assert.equal(r.value, m);
    }
    const bad = parseRoundingMode("UNNECESSARY");
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, CODE_DECIMAL_INVALID);
  });

  it("works with @seroni/core all() field error collector", () => {
    const collected = all({
      amount: Decimal.parse("1e3"),
      currency: Currency.of("ZZZ"),
      unit: Unit.parse("furlong"),
    });
    assert.equal(collected.ok, false);
    assert.ok(collected.error["amount"]?.startsWith("DECIMAL_INVALID:"));
    assert.ok(collected.error["currency"]?.startsWith("CURRENCY_UNKNOWN:"));
    assert.ok(collected.error["unit"]?.startsWith("UNIT_UNKNOWN:"));
    assert.equal(isMeasureError(null), false);
    assert.equal(isMeasureError({ code: "OTHER" }), false);
  });
});

describe("Money and ExchangeRate edge cases", () => {
  it("supports zero, negate, abs, equality, and same-currency ExchangeRate", () => {
    const z = Money.zero(Currencies.ZAR);
    assert.equal(z.toString(), "0.00 ZAR");
    assert.equal(z.isZero(), true);
    assert.equal(z.signum(), 0);

    const m = Money.mustParse("10.0", "ZAR");
    assert.equal(m.equals(Money.mustParse("10.00", "ZAR")), true);
    assert.equal(m.equals(Money.mustParse("10.0", "USD")), false);
    assert.equal(m.negate().signum(), -1);
    assert.equal(m.negate().abs().toString(), "10.0 ZAR");

    const asOf = instantFromMillis(Date.UTC(2026, 10, 3, 12, 0, 0));
    const identity = ExchangeRate.of(Currencies.ZAR, Currencies.ZAR, Decimal.ONE, asOf);
    assert.equal(identity.ok, true);
    assert.equal(identity.value.from, Currencies.ZAR);
    assert.equal(identity.value.to, Currencies.ZAR);
    assert.equal(identity.value.rate.toString(), "1");
    assert.equal(identity.value.asOf, asOf);
    assert.equal(identity.value.equals(identity.value), true);

    const converted = identity.value.convert(Money.mustParse("12.345", "ZAR"), RoundingMode.HALF_EVEN);
    assert.equal(converted.ok, true);
    assert.equal(converted.value.toString(), "12.34 ZAR");

    const wrongSource = identity.value.convert(Money.mustParse("1", "USD"), RoundingMode.UP);
    assert.equal(wrongSource.ok, false);
    assert.equal(wrongSource.error.code, CODE_CURRENCY_MISMATCH);
  });

  it("allocation parts always sum exactly to the rounded amount across currencies", () => {
    const configs: [string, string, string[], RoundingMode][] = [
      ["100.00", "ZAR", ["1", "1", "1"], RoundingMode.HALF_EVEN],
      ["-100.00", "ZAR", ["1", "1", "1"], RoundingMode.HALF_UP],
      ["0.05", "ZAR", ["0", "1", "1"], RoundingMode.HALF_UP],
      ["-0.05", "ZAR", ["0", "1", "1"], RoundingMode.FLOOR],
      ["100", "JPY", ["1", "2", "3", "4"], RoundingMode.CEILING],
      ["1.0005", "BHD", ["1", "1", "1"], RoundingMode.HALF_UP],
      ["1.00005", "CLF", ["3", "7"], RoundingMode.HALF_EVEN],
    ];
    for (const [amount, curr, ratios, mode] of configs) {
      const m = Money.mustParse(amount, curr);
      const parts = m.allocate(
        ratios.map((r) => Decimal.mustParse(r)),
        mode,
      );
      assert.equal(parts.ok, true);
      const sum = Money.sum(parts.value);
      assert.equal(sum.ok, true);
      assert.equal(sum.value.toString(), m.round(mode).toString());
      for (let i = 0; i < ratios.length; i++) {
        if (ratios[i] === "0") {
          assert.equal(parts.value[i]?.isZero(), true);
        }
      }
    }
  });
});

describe("UnitRegistry and Quantity edge cases", () => {
  it("registers custom partner aliases without mutating built-in registry", () => {
    const reg = UnitRegistry.builtin().with("KILO", Unit.KGM);
    assert.equal(reg.ok, true);

    const parsed = reg.value.parse("kilo");
    assert.equal(parsed.ok, true);
    assert.equal(parsed.value, Unit.KGM);

    const builtin = UnitRegistry.builtin().parse("KILO");
    assert.equal(builtin.ok, false);
    assert.equal(builtin.error.code, CODE_UNIT_UNKNOWN);

    // Refuses blank, built-in code, or built-in alias collisions
    for (const bad of ["", "   ", "KGM", "kg", "KG", "m3"]) {
      const res = UnitRegistry.builtin().with(bad, Unit.GRM);
      assert.equal(res.ok, false, `alias ${JSON.stringify(bad)} should be rejected`);
      assert.equal(res.error.code, CODE_UNIT_UNKNOWN);
    }
  });

  it("enforces equality vs comparison and packaging-before-dimension error precedence", () => {
    const a = Quantity.mustParse("1000", "GRM");
    const b = Quantity.mustParse("1", "KGM");
    assert.equal(a.equals(b), false);
    const cmp = a.compareTo(b);
    assert.equal(cmp.ok, true);
    assert.equal(cmp.value, 0);

    // Packaging unit checked before dimension
    const p2m = Quantity.mustParse("1", "XPX").to(Unit.KGM, 2, RoundingMode.UP);
    assert.equal(p2m.ok, false);
    assert.equal(p2m.error.code, CODE_NO_CONVERSION);

    const m2p = Quantity.mustParse("1", "KGM").to(Unit.XPX, 2, RoundingMode.UP);
    assert.equal(m2p.ok, false);
    assert.equal(m2p.error.code, CODE_NO_CONVERSION);

    const p2p = Quantity.mustParse("1", "XPX").to(Unit.XPX, 2, RoundingMode.UP);
    assert.equal(p2p.ok, false);
    assert.equal(p2p.error.code, CODE_NO_CONVERSION);

    assert.equal(Quantity.mustParse("0", "KGM").isZero(), true);
    assert.equal(Quantity.mustParse("-5", "KGM").signum(), -1);
    assert.equal(Unit.KGM.dimension, Dimension.MASS);
    assert.equal(Unit.MTK.symbol, "m²");
  });

  it("Packaging refuses non-integer counts and supports bigint counts", () => {
    const base = Packaging.of(Unit.C62);
    assert.equal(base.ok, true);
    const nonInt = base.value.level(Unit.XCT, 1.5);
    assert.equal(nonInt.ok, false);
    assert.equal(nonInt.error.code, CODE_PACKAGING_INVALID);

    const big = base.value.level(Unit.XCT, 1000n);
    assert.equal(big.ok, true);
    const conv = big.value.convertExact(Quantity.mustParse("2", "XCT"), Unit.C62);
    assert.equal(conv.ok, true);
    assert.equal(conv.value.toString(), "2000 C62");

    const notIn = big.value.breakdown(Quantity.mustParse("1", "XPX"));
    assert.equal(notIn.ok, false);
    assert.equal(notIn.error.code, CODE_UNIT_NOT_IN_PACKAGING);
  });

  it("DensityFactor and chargeableWeight reject invalid inputs", () => {
    const badDiv = DensityFactor.divisor(Decimal.ZERO);
    assert.equal(badDiv.ok, false);
    assert.equal(badDiv.error.code, CODE_RATE_INVALID);

    const factor = DensityFactor.divisor(Decimal.mustParse("6000"));
    assert.equal(factor.ok, true);

    const badActual = chargeableWeight(
      Quantity.mustParse("1", "MTR"),
      Quantity.mustParse("1", "MTQ"),
      factor.value,
      2,
      RoundingMode.HALF_EVEN,
    );
    assert.equal(badActual.ok, false);
    assert.equal(badActual.error.code, CODE_DIMENSION_MISMATCH);

    const badVol = chargeableWeight(
      Quantity.mustParse("1", "KGM"),
      Quantity.mustParse("1", "MTK"),
      factor.value,
      2,
      RoundingMode.HALF_EVEN,
    );
    assert.equal(badVol.ok, false);
    assert.equal(badVol.error.code, CODE_DIMENSION_MISMATCH);
  });
});

describe("Wire JSON and OpenAPI schemas", () => {
  it("serialises and strictly parses Decimal, Currency, Money, Unit, Quantity, and UnitPrice", () => {
    const d = Decimal.mustParse("3132.40");
    assert.equal(JSON.stringify(d), '"3132.40"');
    assert.equal(Decimal.fromJson("3132.40").ok, true);
    assert.equal(Decimal.fromJson(3132.4).ok, false);

    assert.equal(JSON.stringify(Currencies.ZAR), '"ZAR"');
    assert.equal(Currency.fromJson("ZAR").ok, true);
    assert.equal(Currency.fromJson(123).ok, false);

    assert.equal(JSON.stringify(Unit.MTQ), '"MTQ"');
    const uAlias = Unit.fromJson("m3");
    assert.equal(uAlias.ok, true);
    assert.equal(uAlias.value, Unit.MTQ);
    assert.equal(JSON.stringify(uAlias.value), '"MTQ"');
    assert.equal(Unit.fromJson(42).ok, false);

    const money = Money.mustParse("3132.480", "ZAR");
    const moneyWire = JSON.stringify(money);
    assert.equal(moneyWire, '{"amount":"3132.480","currency":"ZAR"}');
    const moneyBack = Money.fromJson(JSON.parse(moneyWire));
    assert.equal(moneyBack.ok, true);
    assert.equal(moneyBack.value.amount.scale, 3);
    assert.equal(moneyBack.value.equals(money), true);

    const qty = Quantity.mustParse("7831.2", "KGM");
    const qtyWire = JSON.stringify(qty);
    assert.equal(qtyWire, '{"value":"7831.2","unit":"KGM"}');
    const qtyFromAlias = Quantity.fromJson({ value: "7831.2", unit: "kg" });
    assert.equal(qtyFromAlias.ok, true);
    assert.equal(JSON.stringify(qtyFromAlias.value), '{"value":"7831.2","unit":"KGM"}');

    const up = UnitPrice.of(Money.mustParse("0.40", "ZAR"), Unit.KGM);
    assert.equal(up.ok, true);
    assert.equal(up.value.toString(), "0.40 ZAR/KGM");
    const upWire = JSON.stringify(up.value);
    assert.equal(upWire, '{"price":{"amount":"0.40","currency":"ZAR"},"per":"KGM"}');
    const upBack = UnitPrice.fromJson(JSON.parse(upWire));
    assert.equal(upBack.ok, true);
    assert.equal(upBack.value.equals(up.value), true);
  });

  it("refuses malformed JSON wire values with contract error codes", () => {
    const badMoney: [unknown, string][] = [
      [null, CODE_DECIMAL_INVALID],
      [[], CODE_DECIMAL_INVALID],
      [{ amount: 3132.48, currency: "ZAR" }, CODE_DECIMAL_INVALID],
      [{ amount: "1" }, CODE_CURRENCY_UNKNOWN],
      [{ amount: "1", currency: "ZAR", extra: 1 }, CODE_DECIMAL_INVALID],
      [{ amount: "1e3", currency: "ZAR" }, CODE_DECIMAL_INVALID],
      [{ amount: "1", currency: "ZZZ" }, CODE_CURRENCY_UNKNOWN],
    ];
    for (const [raw, code] of badMoney) {
      const r = Money.fromJson(raw);
      assert.equal(r.ok, false, `Money.fromJson(${JSON.stringify(raw)}) should fail`);
      assert.equal(r.error.code, code);
    }

    const badQty: [unknown, string][] = [
      [null, CODE_DECIMAL_INVALID],
      [{ value: 7831.2, unit: "KGM" }, CODE_DECIMAL_INVALID],
      [{ value: "1", unit: "furlong" }, CODE_UNIT_UNKNOWN],
      [{ value: "1", unit: "KGM", x: 1 }, CODE_DECIMAL_INVALID],
      [{ value: "1" }, CODE_UNIT_UNKNOWN],
    ];
    for (const [raw, code] of badQty) {
      const r = Quantity.fromJson(raw);
      assert.equal(r.ok, false, `Quantity.fromJson(${JSON.stringify(raw)}) should fail`);
      assert.equal(r.error.code, code);
    }

    const badUp: [unknown, string][] = [
      [null, CODE_DECIMAL_INVALID],
      [{ price: { amount: "1", currency: "ZAR" }, per: "XPX" }, CODE_NO_CONVERSION],
      [{ price: { amount: "1", currency: "ZAR" }, per: "CEL" }, CODE_TEMPERATURE_NOT_ADDITIVE],
      [{ price: { amount: 1, currency: "ZAR" }, per: "KGM" }, CODE_DECIMAL_INVALID],
      [{ price: { amount: "1", currency: "ZAR" }, per: "KGM", extra: true }, CODE_DECIMAL_INVALID],
      [{ price: { amount: "1", currency: "ZAR" } }, CODE_UNIT_UNKNOWN],
    ];
    for (const [raw, code] of badUp) {
      const r = UnitPrice.fromJson(raw);
      assert.equal(r.ok, false, `UnitPrice.fromJson(${JSON.stringify(raw)}) should fail`);
      assert.equal(r.error.code, code);
    }
  });

  it("exports OpenAPI JSON Schemas matching contract section 5", () => {
    assert.deepEqual(DECIMAL_JSON_SCHEMA, { type: "string", format: "decimal" });
    assert.deepEqual(CURRENCY_JSON_SCHEMA, { type: "string", pattern: "^[A-Z]{3}$" });
    assert.deepEqual(UNIT_JSON_SCHEMA, { type: "string" });
    assert.equal(MONEY_JSON_SCHEMA.additionalProperties, false);
    assert.deepEqual(MONEY_JSON_SCHEMA.required, ["amount", "currency"]);
    assert.equal(QUANTITY_JSON_SCHEMA.additionalProperties, false);
    assert.deepEqual(QUANTITY_JSON_SCHEMA.required, ["value", "unit"]);
    assert.equal(UNIT_PRICE_JSON_SCHEMA.additionalProperties, false);
    assert.deepEqual(UNIT_PRICE_JSON_SCHEMA.required, ["price", "per"]);
  });
});
