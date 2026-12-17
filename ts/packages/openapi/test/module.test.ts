import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, memoryEnvironment, memoryFileSystem } from "@seroni/core";
import { OpenApiModule, buildDocument, operation, Str, Rec } from "../src/index.ts";

const Thing = Rec("Thing", { id: Str() });
const get = operation({ id: "getThing", method: "GET", path: "/api/things/{id}", params: { id: Str() }, response: Thing, auth: { context: true } });
const ping = operation({ id: "ping", method: "POST", path: "/api/ping", response: Thing });

describe("OpenApiModule declaration commands", () => {
  it("claims openapi and routes, which print the document and the operations without configuration", async () => {
    const app = App.declare({ name: "demo", fs: memoryFileSystem({}), env: memoryEnvironment({ APP_ENV: "test" }) });
    const api = app.module(OpenApiModule);
    const spec = { info: { title: "demo", version: "1" }, operations: [get, ping], operationsOnly: true };
    api.document(spec);
    const run = async (name: string, args: string[]): Promise<{ code: number; out: string }> => {
      let out = "";
      const code = (await app.declarationCommand(name)?.(args, { write: (t) => void (out += t) })) ?? -1;
      return { code, out };
    };
    const doc = buildDocument(spec);
    assert.equal(doc.ok, true);
    assert.deepEqual(await run("openapi", []), { code: 0, out: doc.ok ? doc.value : "" });
    assert.equal((await run("openapi", ["--bad"])).code, 2);
    const routes = await run("routes", []);
    assert.equal(routes.code, 0);
    assert.deepEqual(routes.out.split("\n").slice(0, 3), [
      "METHOD  PATTERN           ID        PERMISSION  OPERATORS_ONLY",
      "POST    /api/ping         ping      -           false",
      "GET     /api/things/{id}  getThing  -           false",
    ]);
    const json = JSON.parse((await run("routes", ["--json"])).out) as { method: string; pattern: string }[];
    assert.deepEqual(json.map((r) => `${r.method} ${r.pattern}`), ["POST /api/ping", "GET /api/things/{id}"]);
  });
});
