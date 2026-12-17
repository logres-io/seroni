import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildDocument } from "@seroni/openapi";
import { readConformanceText } from "@seroni/testing";
import { ordersDocument } from "../src/index.ts";

// conformance/openapi/orders-demo.json is the document of every language's demo, compared byte for
// byte. It is read from there; the demo commits no copy of its own.
const shared = readConformanceText("openapi/orders-demo.json");

describe("the OpenAPI document of orders-demo", () => {
  it("is conformance/openapi/orders-demo.json, byte for byte", () => {
    const built = buildDocument(ordersDocument);
    assert.ok(built.ok, built.ok ? "" : JSON.stringify(built.error));
    assert.equal(built.value, shared);
  });

  it("is what the openapi command prints, without a configuration or a database", async () => {
    const run = await promisify(execFile)(process.execPath, ["src/main.ts", "openapi"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { PATH: process.env["PATH"], APP_ENV: "production" },
    });
    assert.equal(run.stdout, shared);
  });
});
