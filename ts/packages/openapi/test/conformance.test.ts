import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readConformanceText } from "@seroni/testing";
import { buildDocument, type DocumentSpec } from "../src/index.ts";
import * as api from "./fixture-api.ts";
import { fromDocument } from "./from-document.ts";

export function emit(spec: DocumentSpec): string {
  const r = buildDocument(spec);
  assert.equal(r.ok, true, r.ok ? "" : JSON.stringify(r.error));
  return r.ok ? r.value : "";
}

function firstDifference(a: string, b: string): string {
  const x = a.split("\n");
  const y = b.split("\n");
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) return `line ${i + 1}: expected ${x[i]} got ${y[i]}`;
  }
  return "";
}

function same(name: string, got: string): void {
  const want = readConformanceText(`openapi/${name}`);
  assert.equal(got === want, true, `${name} differs: ${firstDifference(want, got)}`);
}

const fixtureSpec: DocumentSpec = {
  info: { title: "fixture", version: "1" },
  operations: api.fixtureOperations,
  security: api.fixtureSecurity,
};
const authSpec: DocumentSpec = {
  info: { title: "flowcatalyst-auth", version: "1" },
  operations: [api.getAuthSession, api.logout],
  security: api.authSecurity,
};
const ordersSpec: DocumentSpec = {
  info: { title: "orders-demo", version: "1" },
  operations: [...api.ordersOperations, api.getAuthSession, api.logout],
  security: api.authSecurity,
};

describe("conformance/openapi (exact bytes)", () => {
  it("fixture.json, rebuilt as operations", () => {
    same("fixture.json", emit(fixtureSpec));
  });

  it("auth.json, rebuilt as operations", () => {
    same("auth.json", emit(authSpec));
  });

  it("orders-demo.json, rebuilt as operations", () => {
    same("orders-demo.json", emit(ordersSpec));
  });

  it("the document does not depend on the declaration order", () => {
    same(
      "fixture.json",
      emit({ ...fixtureSpec, operations: [...api.fixtureOperations].reverse(), security: [...api.fixtureSecurity].reverse() }),
    );
  });

  it("two emissions are byte-equal", () => {
    assert.equal(emit(fixtureSpec), emit(fixtureSpec));
    assert.equal(emit(ordersSpec), emit(ordersSpec));
  });

  // The 84 KB admin document (26 operations, 45 schemas) is not written out by hand: it is read
  // back into operations by test/from-document.ts and emitted again. The same reader runs on the
  // three hand-written documents, so a reader fault shows there first.
  for (const file of ["fixture.json", "auth.json", "orders-demo.json", "orders-demo-admin.json"]) {
    it(`${file}, read back into operations and emitted again`, () => {
      const doc = JSON.parse(readConformanceText(`openapi/${file}`)) as Record<string, unknown>;
      const back = fromDocument(doc);
      same(file, emit({ info: back.info, operations: back.operations, security: back.security }));
    });
  }
});
