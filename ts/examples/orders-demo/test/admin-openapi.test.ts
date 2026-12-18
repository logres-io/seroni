import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDocument } from "@seroni/openapi";
import { readConformanceText } from "@seroni/testing";
import { ordersAdminDocument, ordersDocument } from "../src/index.ts";

// conformance/openapi/orders-demo-admin.json is the document of the whole application in every
// language: the orders API, the admin area and the session endpoints. The demo is one application
// with two documents (as Java's is, with `declareWithoutAdmin`): `ordersDocument` is the orders API
// alone, which openapi.test.ts compares with orders-demo.json; `declareOrdersDemo({ admin: true })`
// serves and documents the admin area as well.
const shared = readConformanceText("openapi/orders-demo-admin.json");

describe("the OpenAPI document of orders-demo with its admin area", () => {
  it("is conformance/openapi/orders-demo-admin.json, byte for byte", () => {
    const built = buildDocument(ordersAdminDocument);
    assert.ok(built.ok, built.ok ? "" : JSON.stringify(built.error));
    assert.equal(built.value, shared);
  });

  it("is not the document of the orders API alone", () => {
    const alone = buildDocument(ordersDocument);
    assert.ok(alone.ok);
    assert.notEqual(alone.value, shared);
  });
});
