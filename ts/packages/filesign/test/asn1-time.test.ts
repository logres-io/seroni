import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeAsn1Time, parseDerElement } from "../src/cms/asn1.ts";

function timeOf(tag: number, text: string): number {
  const der = parseDerElement(new Uint8Array([tag, text.length, ...Buffer.from(text, "ascii")]));
  assert.ok(der.ok);
  const t = decodeAsn1Time(der.value);
  assert.ok(t.ok, t.ok ? "" : t.error);
  return t.value.getTime();
}

describe("ASN.1 times", () => {
  it("reads a GeneralizedTime in the years 0 to 99 as written, as Go's encoding/asn1 does", () => {
    assert.equal(timeOf(24, "00500101120000Z"), Date.parse("0050-01-01T12:00:00Z"));
    assert.equal(timeOf(24, "20261217120000.5Z"), Date.parse("2026-12-17T12:00:00.500Z"));
  });

  it("reads a UTCTime's two-digit year as 1950 to 2049", () => {
    assert.equal(timeOf(23, "500101000000Z"), Date.parse("1950-01-01T00:00:00Z"));
    assert.equal(timeOf(23, "491231235959Z"), Date.parse("2049-12-31T23:59:59Z"));
  });
});
