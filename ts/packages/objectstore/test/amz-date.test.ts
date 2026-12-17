import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAmzDate } from "@seroni/objectstore";

describe("parseAmzDate", () => {
  it("reads every year as written (Date.UTC reads 0 to 99 as the 1900s)", () => {
    assert.equal(parseAmzDate("20261217T120000Z"), Date.parse("2026-12-17T12:00:00Z"));
    assert.equal(parseAmzDate("00500101T000000Z"), Date.parse("0050-01-01T00:00:00Z"));
    assert.equal(parseAmzDate("2026-12-17"), undefined);
  });
});
