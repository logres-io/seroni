import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bearer, cookie, emitDocument, type OperationData } from "@seroni/openapi";
import { readConformanceJson } from "@seroni/testing";
import { declareAdmin } from "../src/index.ts";
import { clientsAdmin } from "../src/clients.ts";
import { flagsAdmin } from "../src/flags.ts";
import { partitionsAdmin } from "../src/partitions.ts";
import { platformConfigAdmin } from "../src/platform-config.ts";
import { activityAdmin, eventTypesAdmin, rolesAdmin, usersAdmin } from "../src/platform/index.ts";
import { workflowsAdmin } from "../src/workflows.ts";
import { code, must } from "./helpers.ts";

interface Doc {
  readonly paths: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>>;
  readonly components: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

function documentOf(operations: readonly OperationData[]): Doc {
  return JSON.parse(
    must(
      emitDocument({
        info: { title: "orders-demo", version: "1" },
        operations,
        security: [
          { name: "session", scheme: cookie("__Host-fw_session") },
          { name: "bearer", scheme: bearer("JWT") },
        ],
      }),
    ),
  ) as Doc;
}

describe("the document of the admin operations", () => {
  const app = code("orders-demo");

  it("is the one of conformance/openapi/orders-demo-admin.json", () => {
    const want = readConformanceJson<Doc>("openapi/orders-demo-admin.json");
    const parts = [eventTypesAdmin(app), rolesAdmin(app), usersAdmin(app), activityAdmin(app)];
    const got = documentOf(
      declareAdmin({ application: app, config: true, sections: parts.map((p) => p.section) }).operations,
    );
    const adminPaths = Object.keys(want.paths).filter(
      (p) => p.startsWith("/api/admin/") && !p.startsWith("/api/admin/orders/"), // the example's own section
    );
    assert.equal(adminPaths.length, 17);
    assert.deepEqual(Object.keys(got.paths).sort(), adminPaths.sort());
    for (const p of adminPaths) assert.deepEqual(got.paths[p], want.paths[p], p);
    const names = Object.keys(want.components["schemas"] ?? {}).filter((n) =>
      /^(Admin|PageAdmin|Invite|Resend|Error$)/.test(n),
    );
    assert.equal(names.length, 31);
    assert.deepEqual(Object.keys(got.components["schemas"] ?? {}).sort(), names.sort());
    for (const n of names) assert.deepEqual(got.components["schemas"]?.[n], want.components["schemas"]?.[n], n);
    assert.deepEqual(got.components["responses"], want.components["responses"]);
  });

  it("holds every section together: no two operations, paths or components collide", () => {
    const parts = [
      eventTypesAdmin(app),
      rolesAdmin(app),
      usersAdmin(app),
      activityAdmin(app),
      platformConfigAdmin(app),
      flagsAdmin(app),
      workflowsAdmin(app),
      partitionsAdmin(app),
      clientsAdmin(app),
    ];
    const admin = declareAdmin({ application: app, config: true, sections: parts.map((p) => p.section) });
    assert.deepEqual(admin.problems, []);
    const doc = documentOf(admin.operations);
    const operators = Object.entries(doc.paths).flatMap(([path, ops]) =>
      Object.entries(ops)
        .filter(([, op]) => op["x-fw-operators-only"] === true)
        .map(([method]) => `${method} ${path}`),
    );
    const of = (prefix: string): number => operators.filter((o) => o.includes(` ${prefix}`)).length;
    assert.deepEqual([of("/api/admin/partitions"), of("/api/admin/clients"), of("/api/admin/flags")], [5, 8, 3]);
    assert.equal(operators.length, 16);
  });

  // Go's flagsadmin.FlagValue.JSONSchema: openapi.OneOf(bool, string); no shared vector covers the
  // flags section, so Go's emitted document was compared by hand on 2026-12-17 (identical)
  it("writes a flag value as Go's FlagValue component: oneOf boolean and string", () => {
    const doc = documentOf(declareAdmin({ application: app, config: true, sections: [flagsAdmin(app).section] }).operations);
    const schemas = doc.components["schemas"] as Record<string, { properties?: Record<string, unknown>; required?: string[] }>;
    assert.deepEqual(schemas["FlagValue"], { oneOf: [{ type: "boolean" }, { type: "string" }] });
    const ref = { $ref: "#/components/schemas/FlagValue" };
    for (const [component, property, required] of [
      ["AdminFlag", "codeDefault", true],
      ["AdminFlag", "defaultOverride", false],
      ["AdminFlagRule", "value", true],
      ["AdminFlagClientOverride", "value", false],
      ["AdminFlagClientOverrideBody", "value", false],
      ["AdminFlagSimulateResult", "value", true],
      ["AdminFlagUpdateBody", "defaultOverride", false],
    ] as const) {
      assert.deepEqual(schemas[component]?.properties?.[property], ref, `${component}.${property}`);
      assert.equal(schemas[component]?.required?.includes(property) ?? false, required, `${component}.${property}`);
    }
  });
});
