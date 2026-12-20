import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, err, launch, memoryEnvironment, memoryFileSystem, ok, startupError } from "@seroni/core";
import { Rec, Str, bind, buildDocument, operation, serveOperations } from "../src/index.ts";

// HTTP contract section 13.2: the server builds the document of the declared operations when it is built and fails
// start-up with every problem, before it opens the port (Go httpfw.NewServer, Java JettyHttpModule). The two checks
// of the whole document (no info, a context-requiring operation without a security scheme) stay with the openapi
// command and the test helpers.

const View = Rec("StartupView", { id: Str() });

async function captured(fn: () => Promise<number>): Promise<{ code: number; stderr: string }> {
  const e = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = ((t: string | Uint8Array) => ((stderr += String(t)), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), stderr };
  } finally {
    process.stderr.write = e;
  }
}

describe("the OpenAPI document at start-up (HTTP contract 13.2)", () => {
  it("a problem in the operations fails start-up with every problem, and the port is never opened", async () => {
    const app = App.declare({ name: "demo", fs: memoryFileSystem({}), env: memoryEnvironment({ APP_ENV: "test" }) });
    const a = operation({ id: "same", method: "GET", path: "/a", response: View });
    const b = operation({ id: "same", method: "GET", path: "/b/{x}", response: View });
    let opened = false;
    const r = await captured(() =>
      launch(app, ["serve"], async () => {
        const routes = serveOperations([a, b], [bind(a, () => ok({ id: "" })), bind(b, () => ok({ id: "" }))]);
        if (!routes.ok) return routes;
        return ok({
          async start() {
            opened = true;
            return err(startupError(["the test server never listens"]));
          },
        });
      }),
    );
    assert.equal(r.code, 1);
    assert.equal(opened, false, "the server must not open its port");
    assert.match(r.stderr, /same: two operations have this id/);
    assert.match(r.stderr, /\{x\} in the pattern \/b\/\{x\} is not declared/);
  });

  it("leaves the whole document's checks to the openapi command: no info and no security scheme still serve", () => {
    const secured = operation({ id: "mine", method: "GET", path: "/mine", auth: { context: true }, response: View });
    const served = serveOperations([secured], [bind(secured, () => ok({ id: "" }))]);
    assert.ok(served.ok, served.ok ? "" : JSON.stringify(served.error.problems));
    const whole = buildDocument({ operations: [secured] });
    assert.ok(!whole.ok, "the openapi command refuses the same operations as a document");
    const text = whole.ok ? "" : whole.error.problems.map((p) => p.message).join("\n");
    assert.match(text, /info/);
    assert.match(text, /no security scheme was contributed/);
  });
});
