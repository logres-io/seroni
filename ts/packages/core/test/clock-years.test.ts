import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatRfc3339, parseRfc3339, parseRfc3339Precise, utcMillis } from "@seroni/core";

// Date.parse reads an ISO instant's year as written, so it is the oracle here.
const iso = (text: string): number => Date.parse(text);

describe("RFC 3339 instants in every year Go's time.Parse accepts (0000 to 9999)", () => {
  for (const text of ["0000-03-01T00:00:00Z", "0001-01-01T00:00:00Z", "0050-06-15T12:30:45Z", "0099-12-31T23:59:59Z", "0100-01-01T00:00:00Z", "9999-12-31T23:59:59Z"]) {
    it(`reads ${text} in its own year`, () => {
      const p = parseRfc3339Precise(text);
      assert.ok(p.ok, p.ok ? "" : p.error);
      assert.equal(p.value.epochSeconds, BigInt(iso(text) / 1000));
      assert.equal(formatRfc3339(p.value), text);
    });
  }

  it("reads the zero instant of Go at an offset", () => {
    const p = parseRfc3339Precise("0001-01-01T01:00:00+01:00");
    assert.ok(p.ok);
    assert.equal(p.value.epochSeconds, -62135596800n);
  });

  it("knows the leap days of the years 0 to 99 (year 0 is one, 100 is not)", () => {
    assert.equal(parseRfc3339Precise("0000-02-29T00:00:00Z").ok, true);
    assert.equal(parseRfc3339Precise("0004-02-29T00:00:00Z").ok, true);
    assert.equal(parseRfc3339Precise("0001-02-29T00:00:00Z").ok, false);
    assert.equal(parseRfc3339Precise("0100-02-29T00:00:00Z").ok, false);
  });

  it("drops the digits past nanoseconds, as Go does", () => {
    const p = parseRfc3339Precise("2026-01-01T00:00:00.1234567891Z");
    assert.ok(p.ok);
    assert.equal(p.value.nanos, 123456789);
    const zero = parseRfc3339Precise("0001-01-01T00:00:00.0000000009Z");
    assert.ok(zero.ok);
    assert.deepEqual(zero.value, { epochSeconds: -62135596800n, nanos: 0 });
  });

  it("gives parseRfc3339 the same year", () => {
    const p = parseRfc3339("0050-06-15T12:30:45.250Z");
    assert.ok(p.ok);
    assert.equal(Number(p.value), iso("0050-06-15T12:30:45.250Z"));
  });

  it("utcMillis is Date.UTC without the 1900s mapping, rolling over the same way", () => {
    assert.equal(utcMillis(50, 0, 1), iso("0050-01-01T00:00:00Z"));
    assert.equal(utcMillis(0, 0, 1, 0, 0, 0, 5), iso("0000-01-01T00:00:00.005Z"));
    assert.equal(utcMillis(99, 11, 32), iso("0100-01-01T00:00:00Z"));
    assert.equal(utcMillis(2026, 12, 1, 25), Date.UTC(2026, 12, 1, 25));
  });
});
