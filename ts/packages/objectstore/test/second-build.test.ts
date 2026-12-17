import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, memoryEnvironment, memoryFileSystem, noopLogger } from "@seroni/core";
import { ObjectStores, ObjectStoresModule, memoryStore } from "../src/index.ts";

describe("ObjectStores.build twice on one boot", () => {
  it("the second build is a Result error, not a throw", async () => {
    const app = App.declare({
      name: "twice",
      fs: memoryFileSystem({}),
      env: memoryEnvironment({ APP_ENV: "test" }),
      logger: noopLogger(),
    });
    const declared = app.module(ObjectStoresModule);
    const cfg = await app.configure();
    assert.ok(cfg.ok);
    const boot = cfg.value.boot;
    const make = () => ObjectStores.builder().declared(declared).store("main", memoryStore());
    const first = await make().build(boot);
    assert.ok(first.ok, JSON.stringify(first));
    const second = await make().build(boot);
    assert.equal(second.ok, false);
  });
});
