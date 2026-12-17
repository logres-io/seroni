import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ErrorKind, instantFromMillis } from "@seroni/core";
import { readConformanceJson } from "@seroni/testing";
import {
  Currencies,
  Currency,
  Decimal,
  DensityFactor,
  ExchangeRate,
  Money,
  Packaging,
  Quantity,
  RoundingMode,
  Unit,
  UnitPrice,
  chargeableWeight,
  isMeasureError,
  parseRoundingMode,
  type CurrencyCode,
  type MeasureError,
  type UnitCode,
} from "../src/index.ts";

function assertMeasureError(error: MeasureError, expectedCode: string, context: string): void {
  assert.equal(isMeasureError(error), true, `${context}: expected MeasureError`);
  assert.equal(error.httpStatus, 400, `${context}: expected HTTP 400`);
  assert.equal(error.kind, ErrorKind.VALIDATION, `${context}: expected VALIDATION kind`);
  assert.equal(error.code, expectedCode, `${context}: got ${error.code}, want ${expectedCode}`);
}

function mustMode(mode: string): RoundingMode {
  const r = parseRoundingMode(mode);
  assert.equal(r.ok, true, `unexpected rounding mode: ${mode}`);
  return r.value;
}

function buildPackaging(levels: readonly string[], counts: readonly string[]) {
  assert.equal(levels.length, counts.length);
  const firstCode = levels[0];
  assert.ok(firstCode !== undefined);
  const firstUnit = Unit.of(firstCode);
  if (!firstUnit.ok) return firstUnit;
  let pkg = Packaging.of(firstUnit.value);
  if (!pkg.ok) return pkg;
  for (let i = 1; i < levels.length; i++) {
    const code = levels[i];
    const countStr = counts[i];
    assert.ok(code !== undefined && countStr !== undefined);
    const u = Unit.of(code);
    if (!u.ok) return u;
    const count = BigInt(countStr);
    pkg = pkg.value.level(u.value, count);
    if (!pkg.ok) return pkg;
  }
  return pkg;
}

interface MoneyObj {
  readonly amount: string;
  readonly currency: string;
}

interface QuantityObj {
  readonly value: string;
  readonly unit: string;
}

describe("measure conformance: iso4217.json", () => {
  it("matches every currency and minor-unit count in iso4217.json", () => {
    const doc = readConformanceJson<{
      currencies: { code: string; minorUnits: number }[];
    }>("measure/iso4217.json");

    assert.equal(Currency.all().length, doc.currencies.length);
    for (const row of doc.currencies) {
      const res = Currency.of(row.code);
      assert.equal(res.ok, true, `Currency.of(${row.code}) failed`);
      assert.equal(res.value.code, row.code);
      assert.equal(res.value.minorUnits, row.minorUnits);
      assert.equal(Currencies[row.code as CurrencyCode], res.value);
    }
  });
});

describe("measure conformance: units.json", () => {
  it("matches every unit, symbol, dimension, and alias in units.json", () => {
    const doc = readConformanceJson<{
      dimensions: { name: string; base: string | null }[];
      units: {
        code: string;
        symbol: string;
        dimension: string;
        factor: { p: string; q: string } | null;
        offset: string | null;
        aliases: string[];
      }[];
    }>("measure/units.json");

    assert.equal(Unit.all().length, doc.units.length);
    for (const row of doc.units) {
      const res = Unit.of(row.code);
      assert.equal(res.ok, true, `Unit.of(${row.code}) failed`);
      const u = res.value;
      assert.equal(u.code, row.code);
      assert.equal(u.symbol, row.symbol);
      assert.equal(u.dimension, row.dimension);
      assert.equal(u.isPackaging(), row.dimension === "packaging");
      assert.equal(Unit[row.code as UnitCode], u);
      for (const alias of row.aliases) {
        const byAlias = Unit.parse(alias);
        assert.equal(byAlias.ok, true, `Unit.parse(${alias}) failed`);
        assert.equal(byAlias.value, u);
        const byUpper = Unit.parse(alias.toUpperCase());
        assert.equal(byUpper.ok, true, `Unit.parse(${alias.toUpperCase()}) failed`);
        assert.equal(byUpper.value, u);
      }
    }
  });
});

describe("measure conformance: decimal.json", () => {
  const doc = readConformanceJson<{
    parse: ({ input: string; expect: string; scale: number } | { input: string; error: string })[];
    arithmetic: { op: "add" | "subtract" | "multiply"; a: string; b: string; expect: string }[];
    compare: { a: string; b: string; expect: number }[];
  }>("measure/decimal.json");

  it(`verifies all ${doc.parse.length} parse vectors`, () => {
    for (const c of doc.parse) {
      const res = Decimal.parse(c.input);
      if ("error" in c) {
        assert.equal(res.ok, false, `Decimal.parse(${JSON.stringify(c.input)}) should fail`);
        assertMeasureError(res.error, c.error, `parse ${c.input}`);
      } else {
        assert.equal(res.ok, true, `Decimal.parse(${JSON.stringify(c.input)}) should succeed`);
        assert.equal(res.value.toString(), c.expect, `parse(${c.input}).toString()`);
        assert.equal(res.value.scale, c.scale, `parse(${c.input}).scale`);
      }
    }
  });

  it(`verifies all ${doc.arithmetic.length} arithmetic vectors`, () => {
    for (const c of doc.arithmetic) {
      const a = Decimal.mustParse(c.a);
      const b = Decimal.mustParse(c.b);
      let got: Decimal;
      switch (c.op) {
        case "add":
          got = a.add(b);
          break;
        case "subtract":
          got = a.subtract(b);
          break;
        case "multiply":
          got = a.multiply(b);
          break;
      }
      assert.equal(got.toString(), c.expect, `${c.a} ${c.op} ${c.b}`);
    }
  });

  it(`verifies all ${doc.compare.length} compare vectors`, () => {
    for (const c of doc.compare) {
      const a = Decimal.mustParse(c.a);
      const b = Decimal.mustParse(c.b);
      assert.equal(a.compareTo(b), c.expect, `compare(${c.a}, ${c.b})`);
      assert.equal(a.equals(b), c.expect === 0, `equals(${c.a}, ${c.b})`);
    }
  });
});

describe("measure conformance: rounding.json", () => {
  const doc = readConformanceJson<{
    round: { value: string; scale: number; mode: string; expect: string }[];
    divide: (
      | { a: string; b: string; scale: number; mode: string; expect: string }
      | { a: string; b: string; scale: number; mode: string; error: string }
    )[];
  }>("measure/rounding.json");

  it(`verifies all ${doc.round.length} round vectors`, () => {
    for (const c of doc.round) {
      const got = Decimal.mustParse(c.value).round(c.scale, mustMode(c.mode));
      assert.equal(got.toString(), c.expect, `${c.value}.round(${c.scale}, ${c.mode})`);
    }
  });

  it(`verifies all ${doc.divide.length} divide vectors`, () => {
    for (const c of doc.divide) {
      const res = Decimal.mustParse(c.a).divide(Decimal.mustParse(c.b), c.scale, mustMode(c.mode));
      if ("error" in c) {
        assert.equal(res.ok, false, `${c.a}/${c.b} should fail`);
        assertMeasureError(res.error, c.error, `${c.a}/${c.b}`);
      } else {
        assert.equal(res.ok, true, `${c.a}/${c.b} should succeed`);
        assert.equal(res.value.toString(), c.expect, `${c.a}/${c.b} (${c.scale}, ${c.mode})`);
      }
    }
  });
});

describe("measure conformance: money.json", () => {
  const doc = readConformanceJson<{
    currency: ({ code: string; expect: number } | { code: string; error: string })[];
    plus: ({ a: MoneyObj; b: MoneyObj; expect: MoneyObj } | { a: MoneyObj; b: MoneyObj; error: string })[];
    minus: ({ a: MoneyObj; b: MoneyObj; expect: MoneyObj } | { a: MoneyObj; b: MoneyObj; error: string })[];
    compare: ({ a: MoneyObj; b: MoneyObj; expect: number } | { a: MoneyObj; b: MoneyObj; error: string })[];
    times: { a: MoneyObj; factor: string; expect: MoneyObj }[];
    round: { a: MoneyObj; mode: string; scale: number | null; expect: MoneyObj }[];
    sum: ({ values: MoneyObj[]; expect: MoneyObj[] } | { values: MoneyObj[]; error: string })[];
    allocate: (
      | { amount: MoneyObj; ratios: string[]; mode: string; expect: MoneyObj[] }
      | { amount: MoneyObj; ratios: string[]; mode: string; error: string }
    )[];
    exchange: (
      | { from: string; to: string; rate: string; amount: MoneyObj; mode: string; expect: MoneyObj }
      | { from: string; to: string; rate: string; amount: MoneyObj; mode: string; error: string }
    )[];
  }>("measure/money.json");

  const asMoney = (m: MoneyObj): Money => Money.mustParse(m.amount, m.currency);

  it(`verifies all ${doc.currency.length} currency vectors`, () => {
    for (const c of doc.currency) {
      const res = Currency.of(c.code);
      if ("error" in c) {
        assert.equal(res.ok, false, `Currency.of(${c.code}) should fail`);
        assertMeasureError(res.error, c.error, `currency ${c.code}`);
      } else {
        assert.equal(res.ok, true, `Currency.of(${c.code}) should succeed`);
        assert.equal(res.value.minorUnits, c.expect);
      }
    }
  });

  it(`verifies plus (${doc.plus.length}), minus (${doc.minus.length}), compare (${doc.compare.length}), times (${doc.times.length})`, () => {
    for (const c of doc.plus) {
      const res = asMoney(c.a).plus(asMoney(c.b));
      if ("error" in c) {
        assert.equal(res.ok, false);
        assertMeasureError(res.error, c.error, "money.plus");
      } else {
        assert.equal(res.ok, true);
        assert.deepEqual(res.value.toJSON(), c.expect);
      }
    }
    for (const c of doc.minus) {
      const res = asMoney(c.a).minus(asMoney(c.b));
      if ("error" in c) {
        assert.equal(res.ok, false);
        assertMeasureError(res.error, c.error, "money.minus");
      } else {
        assert.equal(res.ok, true);
        assert.deepEqual(res.value.toJSON(), c.expect);
      }
    }
    for (const c of doc.compare) {
      const res = asMoney(c.a).compareTo(asMoney(c.b));
      if ("error" in c) {
        assert.equal(res.ok, false);
        assertMeasureError(res.error, c.error, "money.compare");
      } else {
        assert.equal(res.ok, true);
        assert.equal(res.value, c.expect);
      }
    }
    for (const c of doc.times) {
      const got = asMoney(c.a).times(Decimal.mustParse(c.factor));
      assert.deepEqual(got.toJSON(), c.expect);
    }
  });

  it(`verifies all ${doc.round.length} round vectors`, () => {
    for (const c of doc.round) {
      const m = asMoney(c.a);
      const mode = mustMode(c.mode);
      const got = c.scale === null ? m.round(mode) : m.roundTo(c.scale, mode);
      assert.deepEqual(got.toJSON(), c.expect);
    }
  });

  it(`verifies all ${doc.sum.length} sum vectors`, () => {
    for (const c of doc.sum) {
      const res = Money.sum(c.values.map(asMoney));
      if ("error" in c) {
        assert.equal(res.ok, false);
        assertMeasureError(res.error, c.error, "money.sum");
      } else {
        assert.equal(res.ok, true);
        assert.equal(c.expect.length, 1);
        assert.deepEqual(res.value.toJSON(), c.expect[0]);
      }
    }
  });

  it(`verifies all ${doc.allocate.length} allocate vectors`, () => {
    for (const c of doc.allocate) {
      const ratios = c.ratios.map((r) => Decimal.mustParse(r));
      const res = asMoney(c.amount).allocate(ratios, mustMode(c.mode));
      if ("error" in c) {
        assert.equal(res.ok, false);
        assertMeasureError(res.error, c.error, "money.allocate");
      } else {
        assert.equal(res.ok, true);
        assert.deepEqual(
          res.value.map((p) => p.toJSON()),
          c.expect,
        );
      }
    }
  });

  it(`verifies all ${doc.exchange.length} exchange vectors`, () => {
    const asOf = instantFromMillis(Date.UTC(2026, 10, 3, 0, 0, 0));
    for (const c of doc.exchange) {
      const rateRes = ExchangeRate.of(
        Currency.mustOf(c.from),
        Currency.mustOf(c.to),
        Decimal.mustParse(c.rate),
        asOf,
      );
      if (!rateRes.ok) {
        assert.ok("error" in c, `unexpected exchange rate error: ${rateRes.error.code}`);
        assertMeasureError(rateRes.error, c.error, "exchange.new");
        continue;
      }
      const convRes = rateRes.value.convert(asMoney(c.amount), mustMode(c.mode));
      if ("error" in c) {
        assert.equal(convRes.ok, false);
        assertMeasureError(convRes.error, c.error, "exchange.convert");
      } else {
        assert.equal(convRes.ok, true);
        assert.deepEqual(convRes.value.toJSON(), c.expect);
      }
    }
  });
});

describe("measure conformance: conversions.json", () => {
  const doc = readConformanceJson<{
    parse: ({ input: string; expect: string } | { input: string; error: string })[];
    convert: (
      | { value: string; from: string; to: string; round12: string; exact: string }
      | { value: string; from: string; to: string; round12: string; exactError: string }
    )[];
    arithmetic: (
      | { op: "plus" | "minus"; a: QuantityObj; b: QuantityObj; expect: QuantityObj }
      | { op: "compare"; a: QuantityObj; b: QuantityObj; expect: number }
      | { op: "plus" | "minus" | "compare"; a: QuantityObj; b: QuantityObj; error: string }
    )[];
    times: (
      | { a: QuantityObj; factor: string; expect: QuantityObj }
      | { a: QuantityObj; factor: string; error: string }
    )[];
    to: { a: QuantityObj; to: string; error: string }[];
  }>("measure/conversions.json");

  const asQty = (q: QuantityObj): Quantity => Quantity.mustParse(q.value, q.unit);

  it(`verifies all ${doc.parse.length} unit parse vectors`, () => {
    for (const c of doc.parse) {
      const res = Unit.parse(c.input);
      if ("error" in c) {
        assert.equal(res.ok, false, `Unit.parse(${JSON.stringify(c.input)}) should fail`);
        assertMeasureError(res.error, c.error, `unit.parse ${c.input}`);
      } else {
        assert.equal(res.ok, true, `Unit.parse(${JSON.stringify(c.input)}) should succeed`);
        assert.equal(res.value.code, c.expect);
      }
    }
  });

  it(`verifies all ${doc.convert.length} pair conversion vectors`, () => {
    for (const c of doc.convert) {
      const q = Quantity.mustParse(c.value, c.from);
      const target = Unit.mustParse(c.to);
      const r12 = q.to(target, 12, RoundingMode.HALF_EVEN);
      assert.equal(r12.ok, true, `${c.value} ${c.from} -> ${c.to} round12`);
      assert.equal(r12.value.value.toString(), c.round12, `${c.value} ${c.from} -> ${c.to} round12`);
      assert.equal(r12.value.unit, target);

      const ex = q.toExact(target);
      if ("exactError" in c) {
        assert.equal(ex.ok, false, `${c.value} ${c.from} -> ${c.to} exact should fail`);
        assertMeasureError(ex.error, c.exactError, `${c.value} ${c.from} -> ${c.to} exact`);
      } else {
        assert.equal(ex.ok, true, `${c.value} ${c.from} -> ${c.to} exact should succeed`);
        assert.equal(ex.value.value.toString(), c.exact, `${c.value} ${c.from} -> ${c.to} exact`);
        assert.equal(ex.value.unit, target);
      }
    }
  });

  it(`verifies arithmetic (${doc.arithmetic.length}), times (${doc.times.length}), and to errors (${doc.to.length})`, () => {
    for (const c of doc.arithmetic) {
      const a = asQty(c.a);
      const b = asQty(c.b);
      if (c.op === "compare") {
        const res = a.compareTo(b);
        if ("error" in c) {
          assert.equal(res.ok, false);
          assertMeasureError(res.error, c.error, "quantity.compare");
        } else {
          assert.equal(res.ok, true);
          assert.equal(res.value, c.expect);
        }
      } else {
        const res = c.op === "plus" ? a.plus(b) : a.minus(b);
        if ("error" in c) {
          assert.equal(res.ok, false);
          assertMeasureError(res.error, c.error, `quantity.${c.op}`);
        } else {
          assert.equal(res.ok, true);
          assert.deepEqual(res.value.toJSON(), c.expect);
        }
      }
    }
    for (const c of doc.times) {
      const res = asQty(c.a).times(Decimal.mustParse(c.factor));
      if ("error" in c) {
        assert.equal(res.ok, false);
        assertMeasureError(res.error, c.error, "quantity.times");
      } else {
        assert.equal(res.ok, true);
        assert.deepEqual(res.value.toJSON(), c.expect);
      }
    }
    for (const c of doc.to) {
      const a = asQty(c.a);
      const target = Unit.mustParse(c.to);
      const r1 = a.to(target, 6, RoundingMode.HALF_EVEN);
      assert.equal(r1.ok, false);
      assertMeasureError(r1.error, c.error, `quantity.to ${c.a.unit}->${c.to}`);
      const r2 = a.toExact(target);
      assert.equal(r2.ok, false);
      assertMeasureError(r2.error, c.error, `quantity.toExact ${c.a.unit}->${c.to}`);
    }
  });
});

describe("measure conformance: packaging.json", () => {
  const doc = readConformanceJson<{
    new: ({ levels: string[]; counts: string[]; expect: "ok" } | { levels: string[]; counts: string[]; error: string })[];
    convert: (
      | { levels: string[]; counts: string[]; quantity: QuantityObj; to: string; round6: string; exact: string }
      | { levels: string[]; counts: string[]; quantity: QuantityObj; to: string; round6: string; exactError: string }
      | { levels: string[]; counts: string[]; quantity: QuantityObj; to: string; error: string }
    )[];
    breakdown: (
      | { levels: string[]; counts: string[]; quantity: QuantityObj; expect: QuantityObj[] }
      | { levels: string[]; counts: string[]; quantity: QuantityObj; error: string }
    )[];
  }>("measure/packaging.json");

  it(`verifies all ${doc.new.length} packaging.new vectors`, () => {
    for (const c of doc.new) {
      const res = buildPackaging(c.levels, c.counts);
      if ("error" in c) {
        assert.equal(res.ok, false);
        assertMeasureError(res.error, c.error, `packaging.new ${c.levels.join(",")}`);
      } else {
        assert.equal(res.ok, true);
        assert.deepEqual(
          res.value.levels.map((u) => u.code),
          c.levels,
        );
      }
    }
  });

  it(`verifies all ${doc.convert.length} packaging.convert vectors`, () => {
    for (const c of doc.convert) {
      const pkg = buildPackaging(c.levels, c.counts);
      assert.equal(pkg.ok, true);
      const q = Quantity.mustParse(c.quantity.value, c.quantity.unit);
      const to = Unit.mustParse(c.to);

      const r6 = pkg.value.convert(q, to, 6, RoundingMode.HALF_EVEN);
      const ex = pkg.value.convertExact(q, to);
      if ("error" in c) {
        assert.equal(r6.ok, false);
        assertMeasureError(r6.error, c.error, "packaging.convert");
        assert.equal(ex.ok, false);
        assertMeasureError(ex.error, c.error, "packaging.convertExact");
      } else {
        assert.equal(r6.ok, true);
        assert.equal(r6.value.value.toString(), c.round6);
        assert.equal(r6.value.unit, to);
        if ("exactError" in c) {
          assert.equal(ex.ok, false);
          assertMeasureError(ex.error, c.exactError, "packaging.convertExact");
        } else {
          assert.equal(ex.ok, true);
          assert.equal(ex.value.value.toString(), c.exact);
          assert.equal(ex.value.unit, to);
        }
      }
    }
  });

  it(`verifies all ${doc.breakdown.length} packaging.breakdown vectors`, () => {
    for (const c of doc.breakdown) {
      const pkg = buildPackaging(c.levels, c.counts);
      assert.equal(pkg.ok, true);
      const q = Quantity.mustParse(c.quantity.value, c.quantity.unit);
      const res = pkg.value.breakdown(q);
      if ("error" in c) {
        assert.equal(res.ok, false);
        assertMeasureError(res.error, c.error, "packaging.breakdown");
      } else {
        assert.equal(res.ok, true);
        assert.deepEqual(
          res.value.map((x) => x.toJSON()),
          c.expect,
        );
      }
    }
  });
});

describe("measure conformance: pricing.json", () => {
  const doc = readConformanceJson<{
    unitPrice: (
      | {
          price: MoneyObj;
          per: string;
          quantity: QuantityObj;
          scale: number;
          mode: string;
          expect: MoneyObj;
          exact: MoneyObj;
        }
      | {
          price: MoneyObj;
          per: string;
          quantity: QuantityObj;
          scale: number;
          mode: string;
          expect: MoneyObj;
          exactError: string;
        }
      | {
          price: MoneyObj;
          per: string;
          quantity: QuantityObj;
          scale: number;
          mode: string;
          error: string;
          exactError: string;
        }
    )[];
    chargeable: (
      | {
          actual: QuantityObj;
          volume: QuantityObj;
          factor: { kind: "kgPerCubicMetre" | "divisor"; value: string };
          scale: number;
          mode: string;
          expect: QuantityObj;
        }
      | {
          actual: QuantityObj;
          volume: QuantityObj;
          factor: { kind: "kgPerCubicMetre" | "divisor"; value: string };
          scale: number;
          mode: string;
          error: string;
        }
    )[];
  }>("measure/pricing.json");

  it(`verifies all ${doc.unitPrice.length} unitPrice vectors`, () => {
    for (const c of doc.unitPrice) {
      const upRes = UnitPrice.of(Money.mustParse(c.price.amount, c.price.currency), Unit.mustParse(c.per));
      if (!upRes.ok) {
        assert.ok("error" in c);
        assertMeasureError(upRes.error, c.error, "unitPrice.of");
        continue;
      }
      const q = Quantity.mustParse(c.quantity.value, c.quantity.unit);
      const timesRes = upRes.value.times(q, c.scale, mustMode(c.mode));
      const exactRes = upRes.value.timesExact(q);

      if ("error" in c) {
        assert.equal(timesRes.ok, false);
        assertMeasureError(timesRes.error, c.error, "unitPrice.times");
        assert.equal(exactRes.ok, false);
        assertMeasureError(exactRes.error, c.exactError, "unitPrice.timesExact");
      } else {
        assert.equal(timesRes.ok, true);
        assert.deepEqual(timesRes.value.toJSON(), c.expect);
        if ("exactError" in c) {
          assert.equal(exactRes.ok, false);
          assertMeasureError(exactRes.error, c.exactError, "unitPrice.timesExact");
        } else {
          assert.equal(exactRes.ok, true);
          assert.deepEqual(exactRes.value.toJSON(), c.exact);
        }
      }
    }
  });

  it(`verifies all ${doc.chargeable.length} chargeableWeight vectors`, () => {
    for (const c of doc.chargeable) {
      const fVal = Decimal.mustParse(c.factor.value);
      const fRes =
        c.factor.kind === "kgPerCubicMetre"
          ? DensityFactor.kgPerCubicMetre(fVal)
          : DensityFactor.divisor(fVal);
      if (!fRes.ok) {
        assert.ok("error" in c);
        assertMeasureError(fRes.error, c.error, "densityFactor");
        continue;
      }
      const actual = Quantity.mustParse(c.actual.value, c.actual.unit);
      const volume = Quantity.mustParse(c.volume.value, c.volume.unit);
      const res = chargeableWeight(actual, volume, fRes.value, c.scale, mustMode(c.mode));
      if ("error" in c) {
        assert.equal(res.ok, false);
        assertMeasureError(res.error, c.error, "chargeableWeight");
      } else {
        assert.equal(res.ok, true);
        assert.deepEqual(res.value.toJSON(), c.expect);
      }
    }
  });
});

describe("measure conformance: errors.json", () => {
  const doc = readConformanceJson<{
    cases: Record<string, unknown>[];
  }>("measure/errors.json");

  it(`verifies all ${doc.cases.length} error code vectors`, () => {
    const seenCodes = new Set<string>();
    const asOf = instantFromMillis(Date.UTC(2026, 10, 3, 0, 0, 0));

    for (const c of doc.cases) {
      const op = c["op"] as string;
      const expected = c["error"] as string;
      seenCodes.add(expected);

      let err: MeasureError | undefined;
      switch (op) {
        case "decimal.parse": {
          const r = Decimal.parse(c["input"] as string);
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "decimal.divide": {
          const r = Decimal.mustParse(c["a"] as string).divide(
            Decimal.mustParse(c["b"] as string),
            2,
            RoundingMode.HALF_EVEN,
          );
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "currency.of": {
          const r = Currency.of(c["code"] as string);
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "money.plus": {
          const a = c["a"] as MoneyObj;
          const b = c["b"] as MoneyObj;
          const r = Money.mustParse(a.amount, a.currency).plus(Money.mustParse(b.amount, b.currency));
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "money.sum": {
          const vals = (c["values"] as MoneyObj[]).map((m) => Money.mustParse(m.amount, m.currency));
          const r = Money.sum(vals);
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "money.allocate": {
          const amt = c["amount"] as MoneyObj;
          const ratios = (c["ratios"] as string[]).map((s) => Decimal.mustParse(s));
          const r = Money.mustParse(amt.amount, amt.currency).allocate(ratios, RoundingMode.HALF_EVEN);
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "exchange.new": {
          const r = ExchangeRate.of(
            Currency.mustOf(c["from"] as string),
            Currency.mustOf(c["to"] as string),
            Decimal.mustParse(c["rate"] as string),
            asOf,
          );
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "unit.of": {
          const r = Unit.of(c["input"] as string);
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "quantity.to": {
          const q = c["quantity"] as QuantityObj;
          const r = Quantity.mustParse(q.value, q.unit).to(
            Unit.mustParse(c["to"] as string),
            6,
            RoundingMode.HALF_EVEN,
          );
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "quantity.toExact": {
          const q = c["quantity"] as QuantityObj;
          const r = Quantity.mustParse(q.value, q.unit).toExact(Unit.mustParse(c["to"] as string));
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "quantity.plus": {
          const a = c["a"] as QuantityObj;
          const b = c["b"] as QuantityObj;
          const r = Quantity.mustParse(a.value, a.unit).plus(Quantity.mustParse(b.value, b.unit));
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "quantity.times": {
          const q = c["quantity"] as QuantityObj;
          const r = Quantity.mustParse(q.value, q.unit).times(Decimal.mustParse(c["factor"] as string));
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "packaging.new": {
          const r = buildPackaging(c["levels"] as string[], c["counts"] as string[]);
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "packaging.convert": {
          const pkg = buildPackaging(c["levels"] as string[], c["counts"] as string[]);
          assert.equal(pkg.ok, true);
          const q = c["quantity"] as QuantityObj;
          const r = pkg.value.convert(
            Quantity.mustParse(q.value, q.unit),
            Unit.mustParse(c["to"] as string),
            6,
            RoundingMode.HALF_EVEN,
          );
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        case "unitPrice.new": {
          const p = c["price"] as MoneyObj;
          const r = UnitPrice.of(Money.mustParse(p.amount, p.currency), Unit.mustParse(c["per"] as string));
          assert.equal(r.ok, false);
          err = r.error;
          break;
        }
        default:
          assert.fail(`unhandled errors.json op: ${op}`);
      }
      assert.ok(err !== undefined);
      assertMeasureError(err, expected, `errors.json ${op}`);
    }
    assert.equal(seenCodes.size, 14, "errors.json must cover all 14 contract error codes");
  });
});
