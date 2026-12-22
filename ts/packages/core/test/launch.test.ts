import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, launch, memoryEnvironment, memoryFileSystem, memoryLogger, ok, startupError, err, type Boot, type Serve } from "../src/index.ts";

// How `launch` ends (core contract section 1, "Shutdown").

interface Run {
  readonly code: number;
  readonly stderr: string;
  readonly log: readonly string[];
}

async function run(build: (boot: Boot, stop: () => void) => Promise<Serve>, drain = "30ms"): Promise<Run> {
  const log = memoryLogger();
  let fire: (() => void) | undefined;
  const app = App.declare({
    name: "demo",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({ APP_ENV: "test", APP_SHUTDOWN_DRAIN: drain }),
    logger: log,
    signals: {
      onShutdownSignal(fn) {
        fire = () => fn("SIGTERM");
        return () => undefined;
      },
    },
  });
  const write = process.stderr.write.bind(process.stderr);
  let stderr = "";
  process.stderr.write = ((t: string | Uint8Array) => ((stderr += String(t)), true)) as typeof process.stderr.write;
  try {
    // the signal's handler is there only once the server has started
    const code = await launch(app, [], async (boot) => ok(await build(boot, () => setImmediate(() => fire?.()))));
    return { code, stderr, log: log.records.map((r) => `${r.level} ${r.msg} ${String(r.fields["hook"] ?? "")}`.trim()) };
  } finally {
    process.stderr.write = write;
  }
}

const serving = (stop: () => void, close: () => Promise<void> = async () => undefined): Serve => ({
  async start() {
    stop();
    return ok({ close });
  },
});

describe("the end of launch", () => {
  it("leaves a shutdown hook that overruns the drain behind, logs it, and runs the next one", { timeout: 5_000 }, async () => {
    const ran: string[] = [];
    const r = await run(async (boot, stop) => {
      boot.onShutdown("db", async () => void ran.push("db"));
      boot.onShutdown("stuck", () => new Promise(() => undefined));
      return serving(stop);
    });
    assert.deepEqual([r.code, ran], [0, ["db"]]);
    assert.deepEqual(r.log, ["warn shutdown hook overran app.shutdown.drain; the next one runs stuck"]);
  });

  it("runs the hooks after a server whose close failed", async () => {
    const ran: string[] = [];
    const r = await run(async (boot, stop) => {
      boot.onShutdown("db", async () => void ran.push("db"));
      return serving(stop, async () => {
        throw new Error("close failed");
      });
    });
    assert.deepEqual([r.code, ran, r.log], [0, ["db"], ["error shutdown hook failed server"]]);
  });

  const failing: readonly (readonly [string, (boot: Boot) => Promise<Serve>, string])[] = [
    [
      "build throws",
      async () => {
        throw new Error("no pool");
      },
      "building the application failed: no pool\n",
    ],
    [
      "a start hook throws",
      async (boot) => {
        boot.onStarted("sync", async () => {
          throw new Error("no platform");
        });
        return serving(() => undefined);
      },
      "start hook 'sync' failed: no platform\n",
    ],
    [
      "a start hook refuses",
      async (boot) => {
        boot.onStarted("sync", async () => err(startupError(["refused"])));
        return serving(() => undefined);
      },
      "refused\n",
    ],
    [
      "the server's start throws",
      async () => ({
        async start() {
          throw new Error("no port");
        },
      }),
      "starting the server failed: no port\n",
    ],
  ];
  for (const [name, build, stderr] of failing) {
    it(`runs the shutdown hooks of what started when ${name}`, async () => {
      const ran: string[] = [];
      const r = await run(async (boot) => {
        boot.onShutdown("db", async () => void ran.push("db"));
        boot.onShutdown("mail", async () => void ran.push("mail"));
        return build(boot);
      });
      assert.deepEqual([r.code, r.stderr, ran], [1, stderr, ["mail", "db"]]);
    });
  }
});
