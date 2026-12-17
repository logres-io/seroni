import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, err, memoryEnvironment, memoryFileSystem, startupError, launch, type Module } from "../src/index.ts";

const mod = (id: string, name: string, run: () => Promise<number>, written = "out\n"): Module<void> => ({
  id,
  declare(d) {
    d.declarationCommand(name, async (args, out) => {
      out.write(`${written}${args.join(",")}\n`);
      return run();
    });
  },
});

function app() {
  return App.declare({ name: "demo", fs: memoryFileSystem({}), env: memoryEnvironment({ APP_ENV: "test" }) });
}

async function captured(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  let stdout = "";
  let stderr = "";
  process.stdout.write = ((t: string | Uint8Array) => ((stdout += String(t)), true)) as typeof process.stdout.write;
  process.stderr.write = ((t: string | Uint8Array) => ((stderr += String(t)), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), stdout, stderr };
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
}

describe("declaration-phase commands", () => {
  it("run before configuration is read or anything is built, with the arguments after the name", async () => {
    const a = app();
    a.module(mod("m", "hello", async () => 7));
    let built = false;
    // a configuration problem would fail first if the command did not run before configure
    const r = await captured(() =>
      launch(a, ["hello", "a", "b"], async () => {
        built = true;
        return err(startupError(["not built"]));
      }),
    );
    assert.deepEqual([r.code, r.stdout, built], [7, "out\na,b\n", false]);
  });

  it("report a name claimed twice, or the reserved name serve, as start-up problems", async () => {
    const a = app();
    a.module(mod("one", "hello", async () => 0));
    a.module(mod("two", "hello", async () => 0));
    a.module(mod("three", "serve", async () => 0));
    assert.deepEqual(
      a.problems.map((p) => [p.module, p.key, p.message]),
      [
        ["two", "command hello", "claimed twice (first by module 'one')"],
        ["three", "command serve", "the name 'serve' is reserved"],
      ],
    );
    const r = await captured(() => launch(a, ["hello"], async () => err(startupError(["x"]))));
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes("claimed twice"));
    const cfg = await a.configure();
    assert.equal(cfg.ok, false);
  });

  it("answer a command that throws with exit code 1", async () => {
    const a = app();
    a.module(mod("m", "boom", async () => { throw new Error("it broke"); }));
    const r = await captured(() => launch(a, ["boom"], async () => err(startupError(["x"]))));
    assert.equal(r.code, 1);
    assert.ok(r.stderr.includes("it broke"));
  });
});

describe("an unknown command", () => {
  it("is exit code 2 and lists what is available, and nothing is served", async () => {
    const a = app();
    a.module(mod("m", "hello", async () => 0));
    let served = false;
    const r = await captured(() =>
      launch(a, ["nope"], async () => ({ ok: true as const, value: { async start() { served = true; return err(startupError(["x"])); } } })),
    );
    assert.deepEqual([r.code, served], [2, false]);
    assert.ok(r.stderr.includes('Unknown command "nope" (available: config-schema, hello, list, serve)'), r.stderr);
  });
});
