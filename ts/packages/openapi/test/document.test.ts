import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ok, err, type FileSystemPort } from "@seroni/core";
import { group } from "@seroni/http";
import { readConformanceText } from "@seroni/testing";
import {
  assertCommitted,
  buildDocument,
  describeOperation,
  openapiCommand,
  operation,
  Rec,
  Str,
  type DocumentSpec,
  type Operation,
} from "../src/index.ts";
import * as api from "./fixture-api.ts";

function emit(spec: DocumentSpec): string {
  const r = buildDocument(spec);
  assert.equal(r.ok, true);
  return r.ok ? r.value : "";
}

const ops = [...api.fixtureOperations, ...api.ordersOperations, api.getAuthSession, api.logout];

// Re-declares an operation at a place in a group; the document must not change (contract 14.1 rule 8).
function regroup(op: Operation, root: ReturnType<typeof group>): Operation {
  const at = op.path.startsWith("/api") ? root.at(op.path.slice(4)) : undefined;
  if (at === undefined) return op;
  return operation({
    id: op.id,
    method: op.method,
    at,
    ...(op.summary !== undefined ? { summary: op.summary } : {}),
    ...(op.description !== undefined ? { description: op.description } : {}),
    tags: op.tags,
    params: op.params,
    query: op.query,
    ...(op.body !== undefined ? { body: op.body } : {}),
    ...(op.response !== undefined ? { response: op.response } : {}),
    status: op.status,
    auth: op.secured
      ? { context: true, ...(op.permission !== undefined ? { permission: op.permission } : {}), ...(op.operatorsOnly ? { operatorsOnly: true as const } : {}) }
      : "public",
    errors: op.errors,
  } as never) as unknown as Operation;
}

describe("groups leave the document unchanged", () => {
  const spec = (operations: readonly Operation[]): DocumentSpec => ({
    info: { title: "x", version: "1" },
    operations,
    security: [...api.fixtureSecurity, ...api.authSecurity.filter((s) => !api.fixtureSecurity.some((f) => f.name === s.name))],
  });

  it("is byte-identical for the conformance operations re-declared in a group", () => {
    const grouped = ops.map((o) => regroup(o as unknown as Operation, group({ prefix: "/api" })));
    assert.equal(emit(spec(grouped)), emit(spec(ops as unknown as Operation[])));
  });

  it("is byte-identical when the group hoists the shared tag, permission and error", () => {
    const g = group({ prefix: "/api/orders", tags: ["orders"], errors: [{ status: 409, code: "STALE", message: "stale" }] });
    const plain = operation({ id: "a", method: "GET", path: "/api/orders/x", tags: ["orders"], response: api.Pong, errors: [{ status: 409, code: "STALE", message: "stale" }] });
    const grouped = operation({ id: "a", method: "GET", at: g.at("/x"), response: api.Pong });
    assert.equal(emit({ info: { title: "x", version: "1" }, operations: [grouped] }), emit({ info: { title: "x", version: "1" }, operations: [plain] }));
  });
});

describe("openapi command", () => {
  const spec: DocumentSpec = { info: { title: "fixture", version: "1" }, operations: api.fixtureOperations, security: api.fixtureSecurity };

  it("prints the document", async () => {
    let out = "";
    const code = await openapiCommand(spec, { stdout: (s) => (out += s) }).run([]);
    assert.equal(code, 0);
    assert.equal(out, readConformanceText("openapi/fixture.json"));
  });

  it("writes to --out, answers usage 2, and reports problems with exit 1", async () => {
    const written: [string, string][] = [];
    const io = { stdout: () => undefined, stderr: () => undefined, writeFile: async (p: string, t: string) => void written.push([p, t]) };
    assert.equal(await openapiCommand(spec, io).run(["--out", "a.json"]), 0);
    assert.deepEqual(written.map((w) => w[0]), ["a.json"]);
    assert.equal(await openapiCommand(spec, io).run(["--bogus"]), 2);
    const dup = operation({ id: "d", method: "GET", path: "/d", response: Rec("D", { a: Str() }) });
    let errs = "";
    const bad: DocumentSpec = { info: { title: "t", version: "1" }, operations: [dup, dup] };
    assert.equal(await openapiCommand(bad, { ...io, stderr: (s) => (errs += s) }).run([]), 1);
    assert.match(errs, /the operation is declared twice/);
  });
});

describe("assertCommitted", () => {
  const spec: DocumentSpec = { info: { title: "fixture", version: "1" }, operations: api.fixtureOperations, security: api.fixtureSecurity };
  const fsOf = (text: string | undefined): FileSystemPort => ({
    readText: async () => (text === undefined ? err("not-found") : ok(text)),
    readBytes: async () => err("no"),
    exists: async () => text !== undefined,
    listFiles: async () => err("no"),
  });

  it("passes on the same bytes, names the first differing line otherwise", async () => {
    const want = readConformanceText("openapi/fixture.json");
    await assertCommitted(spec, "f.json", { fs: fsOf(want) });
    await assert.rejects(assertCommitted(spec, "f.json", { fs: fsOf(want.replace('"version": "1"', '"version": "2"')) }), /line 5:[\s\S]*committed[\s\S]*generated/);
    await assert.rejects(assertCommitted(spec, "f.json", { fs: fsOf(undefined) }), /is missing; write it with: openapi --out f.json/);
  });

  it("writes instead when asked to update", async () => {
    let wrote = "";
    await assertCommitted(spec, "f.json", { update: true, writeFile: async (_p, t) => void (wrote = t) });
    assert.equal(wrote, readConformanceText("openapi/fixture.json"));
  });
});

describe("describeOperation", () => {
  it("gives per-part schemas and the components they reach", () => {
    const r = describeOperation(api.getWidget);
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.deepEqual(r.value.path.map((p) => p.name), ["id"]);
      const l = describeOperation(api.listWidgets);
      assert.ok(l.ok && l.value.query.length > 0);
      assert.ok(r.value.response !== undefined);
      assert.ok("Widget" in r.value.components);
    }
  });
});
