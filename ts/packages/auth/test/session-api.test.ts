import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDocument } from "@seroni/openapi";
import { readConformanceText } from "@seroni/testing";
import { authSecurity, getAuthSession, logout, sessionOperations } from "../src/index.ts";

describe("the session operations document (conformance/openapi/auth.json)", () => {
  it("emit the vector byte for byte", () => {
    const built = buildDocument({
      info: { title: "flowcatalyst-auth", version: "1" },
      operations: [getAuthSession, logout],
      security: authSecurity,
    });
    assert.ok(built.ok, JSON.stringify(built));
    assert.equal(built.value, readConformanceText("openapi/auth.json"));
  });

  it("the exported list is the two operations", () => {
    assert.deepEqual(sessionOperations.map((o) => o.id), ["getAuthSession", "logout"]);
  });
});
