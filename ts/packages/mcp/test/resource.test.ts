import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readConformanceJson } from "@seroni/testing";
import { canonicalResource } from "../src/index.ts";

interface Vectors {
  cases: { name: string; uri: string; expect: { canonical?: string; refused?: boolean } }[];
}

describe("conformance/mcp/resource-uris.json", () => {
  const file = readConformanceJson<Vectors>("mcp/resource-uris.json");

  it("has the full set of cases", () => {
    assert.ok(file.cases.length >= 50, `only ${file.cases.length}`);
  });

  for (const c of file.cases) {
    it(c.name, () => {
      const got = canonicalResource(c.uri);
      if (c.expect.refused === true) {
        assert.equal(got.ok, false, `${JSON.stringify(c.uri.slice(0, 80))} was accepted as ${got.ok ? got.value.slice(0, 80) : ""}`);
      } else {
        assert.deepEqual(got, { ok: true, value: c.expect.canonical });
      }
    });
  }
});
