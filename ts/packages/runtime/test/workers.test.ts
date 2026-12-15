import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { threadId } from "node:worker_threads";
import { compileApp, json, route } from "@seroni/http";
import {
  ENV_WORKER_COUNT,
  ENV_WORKER_ID,
  ENV_WORKER_ROLE,
  IsolatedOutboxRunner,
  RUNTIME_NAME,
  buildBunSpawnCommand,
  createCpuPool,
  detectAvailableCores,
  getClusterWorkerInfo,
  isBunStandaloneBinary,
  parseCgroupCpuMax,
  parseWorkerSpec,
  resolveWorkerCount,
  runCluster,
  runIsolatedWorker,
  serveCluster,
  shouldRunBackgroundWorker,
  splitPoolSize,
} from "@seroni/runtime";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(HERE, "fixtures");

async function allocateFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitForHttpReady(url: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Not listening yet
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${url} to become ready`);
}

describe(`@seroni/runtime topology & container-aware CPU detection (${RUNTIME_NAME})`, () => {
  it("detectAvailableCores() returns >= 1 on host and honors Linux cgroup v2/v1 quotas", () => {
    const hostCores = detectAvailableCores();
    assert.equal(Number.isInteger(hostCores), true);
    assert.ok(hostCores >= 1);

    // cgroup v2 cpu.max below host parallelism
    assert.equal(
      detectAvailableCores({
        platform: "linux",
        availableParallelism: () => 8,
        readFileSync: () => "200000 100000\n",
      }),
      2,
    );

    // cgroup v2 fractional quota rounds up via Math.ceil
    assert.equal(
      detectAvailableCores({
        platform: "linux",
        availableParallelism: () => 8,
        readFileSync: () => "250000 100000\n",
      }),
      3,
    );

    // cgroup v2 quota higher than host parallelism clamps to host parallelism
    assert.equal(
      detectAvailableCores({
        platform: "linux",
        availableParallelism: () => 4,
        readFileSync: () => "1600000 100000\n",
      }),
      4,
    );

    // cgroup v2 "max" unlimited uses host parallelism
    assert.equal(
      detectAvailableCores({
        platform: "linux",
        availableParallelism: () => 6,
        readFileSync: () => "max 100000\n",
      }),
      6,
    );

    // cgroup v2 sub-core quota always returns >= 1
    assert.equal(
      detectAvailableCores({
        platform: "linux",
        availableParallelism: () => 8,
        readFileSync: () => "50000 100000\n",
      }),
      1,
    );

    // cgroup v1 fallback when cpu.max is absent
    assert.equal(
      detectAvailableCores({
        platform: "linux",
        availableParallelism: () => 8,
        readFileSync: (p) => {
          if (p.endsWith("cpu.max")) throw new Error("ENOENT");
          if (p.endsWith("cpu.cfs_quota_us")) return "300000\n";
          if (p.endsWith("cpu.cfs_period_us")) return "100000\n";
          throw new Error("ENOENT");
        },
      }),
      3,
    );

    // Non-Linux skips cgroup files
    assert.equal(
      detectAvailableCores({
        platform: "darwin",
        availableParallelism: () => 10,
        readFileSync: () => {
          throw new Error("should not read cgroup on darwin");
        },
      }),
      10,
    );

    assert.equal(parseCgroupCpuMax("max 100000"), undefined);
    assert.equal(parseCgroupCpuMax("invalid"), undefined);
  });

  it("resolveWorkerCount(), parseWorkerSpec(), and splitPoolSize() follow exact rules", () => {
    assert.equal(parseWorkerSpec(undefined), 1);
    assert.equal(parseWorkerSpec(""), 1);
    assert.equal(parseWorkerSpec("auto"), "auto");
    assert.equal(parseWorkerSpec(" AUTO "), "auto");
    assert.equal(parseWorkerSpec("4"), 4);
    assert.equal(parseWorkerSpec("0", 2), 2);
    assert.equal(parseWorkerSpec("-1", 1), 1);
    assert.equal(parseWorkerSpec("bogus", 1), 1);
    assert.equal(parseWorkerSpec(3.9), 3);

    assert.equal(resolveWorkerCount(undefined), 1);
    assert.equal(resolveWorkerCount(0), 1);
    assert.equal(resolveWorkerCount(-5), 1);
    assert.equal(resolveWorkerCount(4), 4);
    assert.equal(resolveWorkerCount(8, 4), 4);
    assert.equal(resolveWorkerCount("auto", undefined, () => 6), 6);
    assert.equal(resolveWorkerCount("auto", 4, () => 6), 4);

    // splitPoolSize: totalPoolMax when workers <= 1, else Math.max(2, Math.floor(total / workers))
    assert.equal(splitPoolSize(16, 1), 16);
    assert.equal(splitPoolSize(1, 1), 1);
    assert.equal(splitPoolSize(16, 0), 16);
    assert.equal(splitPoolSize(16, 2), 8);
    assert.equal(splitPoolSize(16, 3), 5);
    assert.equal(splitPoolSize(16, 4), 4);
    assert.equal(splitPoolSize(4, 8), 2);
  });

  it("cluster role helpers and Bun standalone binary argv detection work cleanly", () => {
    assert.deepEqual(getClusterWorkerInfo({}), {
      workerId: 1,
      workerCount: 1,
      isClustered: false,
      role: "single",
    });
    assert.deepEqual(
      getClusterWorkerInfo({
        [ENV_WORKER_ROLE]: "http",
        [ENV_WORKER_ID]: "2",
        [ENV_WORKER_COUNT]: "4",
      }),
      {
        workerId: 2,
        workerCount: 4,
        isClustered: true,
        role: "http",
      },
    );
    assert.deepEqual(
      getClusterWorkerInfo({
        [ENV_WORKER_ROLE]: "background",
        [ENV_WORKER_COUNT]: "4",
      }),
      {
        workerId: 0,
        workerCount: 4,
        isClustered: true,
        role: "background",
      },
    );

    const w1Env = { [ENV_WORKER_ROLE]: "http", [ENV_WORKER_ID]: "1", [ENV_WORKER_COUNT]: "4" };
    const w2Env = { [ENV_WORKER_ROLE]: "http", [ENV_WORKER_ID]: "2", [ENV_WORKER_COUNT]: "4" };
    const bgEnv = { [ENV_WORKER_ROLE]: "background", [ENV_WORKER_COUNT]: "4" };

    assert.equal(shouldRunBackgroundWorker("single", {}), true);
    assert.equal(shouldRunBackgroundWorker("single", w1Env), true);
    assert.equal(shouldRunBackgroundWorker("single", w2Env), false);
    assert.equal(shouldRunBackgroundWorker("single", bgEnv), true);

    assert.equal(shouldRunBackgroundWorker("dedicated", {}), true);
    assert.equal(shouldRunBackgroundWorker("dedicated", w1Env), false);
    assert.equal(shouldRunBackgroundWorker("dedicated", w2Env), false);
    assert.equal(shouldRunBackgroundWorker("dedicated", bgEnv), true);

    assert.equal(shouldRunBackgroundWorker("all", w2Env), true);

    assert.equal(isBunStandaloneBinary(["bun", "/$bunfs/root/app", "--port", "8080"]), true);
    assert.equal(isBunStandaloneBinary(["bun", "/tmp/main.ts", "--port", "8080"]), false);
    assert.deepEqual(
      buildBunSpawnCommand(
        undefined,
        "/usr/local/bin/my-app",
        [],
        ["bun", "/$bunfs/root/my-app", "--port", "8080"],
      ),
      ["/usr/local/bin/my-app", "--port", "8080"],
    );
    assert.deepEqual(
      buildBunSpawnCommand(
        undefined,
        "/usr/local/bin/bun",
        [],
        ["/usr/local/bin/bun", "/app/main.ts", "--port", "8080"],
      ),
      ["/usr/local/bin/bun", "/app/main.ts", "--port", "8080"],
    );
  });
});

describe(`@seroni/runtime multi-core HTTP cluster (${RUNTIME_NAME})`, () => {
  it("runs workers=1 inline on the main thread with zero child processes", async () => {
    let boundUrl = "";
    const res = await serveCluster({
      workers: 1,
      listen: { host: "127.0.0.1", port: 0 },
      handleSignals: false,
      exitOnShutdown: false,
      onListen(server) {
        boundUrl = server.url;
      },
      createHandler(ctx) {
        assert.equal(ctx.workerId, 1);
        assert.equal(ctx.workerCount, 1);
        assert.equal(ctx.isClustered, false);
        assert.equal(ctx.reusePort, false);
        assert.equal(ctx.splitPoolSize(16), 16);
        const compiled = compileApp({
          routes: [
            route({
              method: "GET",
              path: "/healthz",
              handler: () => json(200, { mode: "single", pid: process.pid }),
            }),
          ],
        });
        if (!compiled.ok) throw new Error("compile failed");
        return {
          handler: compiled.value.handler,
          beginDrain: () => compiled.value.beginDrain(),
        };
      },
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;

    try {
      assert.equal(res.value.mode, "single");
      assert.deepEqual(res.value.pids, [process.pid]);
      const r = await fetch(`${boundUrl}/healthz`);
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { mode: "single", pid: process.pid });
    } finally {
      await res.value.stop(1000);
    }
    const exit = await res.value.waitForExit();
    assert.deepEqual(exit, { ok: true, exitCode: 0, reason: "shutdown" });
  });

  it("spawns 2 HTTP workers + 1 dedicated background worker, serves concurrent HTTP, and drains cleanly", async () => {
    const port = await allocateFreePort();
    const bgMarkerFile = path.join(
      os.tmpdir(),
      `seroni-cluster-bg-${RUNTIME_NAME}-${process.pid}-${Date.now()}.log`,
    );
    const fixturePath = path.join(FIXTURES_DIR, "cluster-http-app.ts");

    const clusterRes = await runCluster({
      workers: 2,
      exec: fixturePath,
      env: {
        TEST_CLUSTER_PORT: String(port),
        TEST_CLUSTER_WORKERS: "2",
        TEST_BG_MARKER_FILE: bgMarkerFile,
      },
      handleSignals: false,
      exitOnShutdown: false,
      worker: async () => {
        // Executed inside spawned child processes via fixturePath
      },
      background: async () => {
        // Executed once inside the dedicated background worker process via fixturePath
      },
    });

    assert.equal(clusterRes.ok, true);
    if (!clusterRes.ok) return;
    const handle = clusterRes.value;

    try {
      assert.equal(handle.mode, "primary");
      assert.equal(handle.workerCount, 2);
      assert.equal(handle.pids.length, 2);
      assert.ok(handle.backgroundPid && handle.backgroundPid !== process.pid);
      for (const pid of handle.pids) {
        assert.notEqual(pid, process.pid);
        assert.notEqual(pid, handle.backgroundPid);
      }

      await waitForHttpReady(`http://127.0.0.1:${port}/info`);

      const responses = await Promise.all(
        Array.from({ length: 20 }, () =>
          fetch(`http://127.0.0.1:${port}/info`, { headers: { Connection: "close" } }).then(
            async (r) => ({
              status: r.status,
              body: (await r.json()) as {
                workerId: number;
                workerCount: number;
                isClustered: boolean;
                reusePort: boolean;
                pid: number;
                runtime: string;
              },
            }),
          ),
        ),
      );

      for (const item of responses) {
        assert.equal(item.status, 200);
        assert.equal(item.body.workerCount, 2);
        assert.equal(item.body.isClustered, true);
        assert.equal(item.body.reusePort, true);
        assert.equal(item.body.runtime, RUNTIME_NAME);
        assert.ok(item.body.workerId === 1 || item.body.workerId === 2);
        assert.ok(handle.pids.includes(item.body.pid));
      }

      // Wait briefly for the dedicated background worker to write its start marker
      const bgDeadline = Date.now() + 3_000;
      while (!fs.existsSync(bgMarkerFile) && Date.now() < bgDeadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      const startLines = fs
        .readFileSync(bgMarkerFile, "utf8")
        .trim()
        .split("\n")
        .filter((l) => l.startsWith("start:"));
      // Exactly ONE background worker started (never 2 duplicate pollers!)
      assert.equal(startLines.length, 1);
      assert.ok(startLines[0]!.includes(":2:true"));

      await handle.stop(3_000);
      const exit = await handle.waitForExit();
      assert.deepEqual(exit, { ok: true, exitCode: 0, reason: "shutdown" });

      const stopLines = fs
        .readFileSync(bgMarkerFile, "utf8")
        .trim()
        .split("\n")
        .filter((l) => l.startsWith("stop:"));
      assert.equal(stopLines.length, 1);
    } finally {
      await handle.stop(1_000);
      try {
        fs.unlinkSync(bgMarkerFile);
      } catch {
        // ignore
      }
    }
  });

  it("reports non-zero exit when all HTTP workers crash", async () => {
    const crashPath = path.join(FIXTURES_DIR, "crash-worker.ts");
    const clusterRes = await runCluster({
      workers: 2,
      exec: crashPath,
      handleSignals: false,
      exitOnShutdown: false,
      worker: async () => {},
    });
    assert.equal(clusterRes.ok, true);
    if (!clusterRes.ok) return;

    const exit = await clusterRes.value.waitForExit();
    assert.equal(exit.ok, false);
    assert.equal(exit.reason, "all-workers-crashed");
    assert.equal(exit.exitCode, 42);
  });
});

describe(`@seroni/runtime isolated background / outbox worker (${RUNTIME_NAME})`, () => {
  it("runs a dedicated OS thread worker with ready handshake and graceful stop", async () => {
    const entry = new URL("./fixtures/isolated-entry.ts", import.meta.url);
    const runner = new IsolatedOutboxRunner({
      name: "test-outbox",
      mode: "thread",
      entry,
      dbPoolSize: 3,
      workerData: { tag: "orders" },
      waitForReady: true,
      readyTimeoutMs: 5_000,
    });

    const startRes = await runner.start();
    assert.equal(startRes.ok, true);
    assert.equal(runner.running, true);
    assert.equal(runner.skipped, false);
    assert.equal(runner.dbPoolSize, 3);
    assert.ok(runner.handle?.threadId && runner.handle.threadId !== threadId);

    const messages: unknown[] = [];
    const unsubscribe = runner.handle!.onMessage((msg) => {
      messages.push(msg);
    });

    try {
      runner.handle!.postMessage({ ping: true });
      const deadline = Date.now() + 3_000;
      while (
        !messages.some(
          (m) => typeof m === "object" && m !== null && (m as { type?: string }).type === "pong",
        ) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }

      const pong = messages.find(
        (m) => typeof m === "object" && m !== null && (m as { type?: string }).type === "pong",
      ) as { type: string; threadId: number; dbPoolSize: number } | undefined;
      assert.ok(pong);
      assert.equal(pong.dbPoolSize, 3);
      assert.notEqual(pong.threadId, threadId);

      await runner.stop(3_000);
      assert.equal(runner.running, false);

      const stopped = messages.find(
        (m) => typeof m === "object" && m !== null && (m as { type?: string }).type === "stopped",
      );
      assert.ok(stopped);
    } finally {
      unsubscribe();
      await runner.stop(1_000);
    }
  });

  it("runIsolatedWorker supports inline thread scripts cleanly", async () => {
    const res = await runIsolatedWorker({
      mode: "thread",
      name: "inline-bg",
      waitForReady: true,
      workerData: { value: 7 },
      script: `
        import { parentPort, workerData } from "node:worker_threads";
        parentPort.on("message", (msg) => {
          if (msg && msg.type === "seroni:shutdown") {
            parentPort.postMessage({ type: "bye", value: workerData.value * 6 });
            parentPort.close();
          }
        });
        parentPort.postMessage({ type: "seroni:ready" });
      `,
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;

    let byeVal = 0;
    res.value.onMessage((m) => {
      if (typeof m === "object" && m !== null && (m as { type?: string }).type === "bye") {
        byeVal = (m as { value: number }).value;
      }
    });
    await res.value.stop(2_000);
    assert.equal(byeVal, 42);
    const exit = await res.value.waitForExit();
    assert.equal(exit.exitCode, 0);
  });

  it("IsolatedOutboxRunner enforces single-poller gating across multi-worker HTTP clusters", async () => {
    let worker2Ran = false;
    const runnerOnWorker2 = new IsolatedOutboxRunner({
      name: "outbox-w2",
      mode: "inline",
      clusterPolicy: "single",
      env: {
        [ENV_WORKER_ROLE]: "http",
        [ENV_WORKER_ID]: "2",
        [ENV_WORKER_COUNT]: "4",
      },
      run: () => {
        worker2Ran = true;
      },
    });
    const r2 = await runnerOnWorker2.start();
    assert.equal(r2.ok, true);
    assert.equal(runnerOnWorker2.skipped, true);
    assert.equal(runnerOnWorker2.running, false);
    assert.equal(worker2Ran, false);

    let worker1Pool = 0;
    let worker1Stopped = false;
    const runnerOnWorker1 = new IsolatedOutboxRunner({
      name: "outbox-w1",
      mode: "inline",
      dbPoolSize: 2,
      clusterPolicy: "single",
      env: {
        [ENV_WORKER_ROLE]: "http",
        [ENV_WORKER_ID]: "1",
        [ENV_WORKER_COUNT]: "4",
      },
      run: (ctx) => {
        worker1Pool = ctx.dbPoolSize;
        return () => {
          worker1Stopped = true;
        };
      },
    });
    const r1 = await runnerOnWorker1.start();
    assert.equal(r1.ok, true);
    assert.equal(runnerOnWorker1.skipped, false);
    assert.equal(runnerOnWorker1.running, true);
    assert.equal(worker1Pool, 2);
    await runnerOnWorker1.stop();
    assert.equal(worker1Stopped, true);
    assert.equal(runnerOnWorker1.running, false);
  });
});

describe(`@seroni/runtime CpuWorkerPool (${RUNTIME_NAME})`, () => {
  it("executes concurrent tasks, supports zero-copy ArrayBuffer transfer, and exposes O(1) stats", async () => {
    const pool = createCpuPool({
      size: 2,
      maxQueue: 32,
      tasks: {
        fib(n: number): number {
          let a = 0;
          let b = 1;
          for (let i = 0; i < n; i++) {
            const next = a + b;
            a = b;
            b = next;
          }
          return a;
        },
        xorBuffer: (buf: ArrayBuffer, ctx) => {
          const view = new Uint8Array(buf);
          for (let i = 0; i < view.length; i++) {
            view[i] = (view[i] ?? 0) ^ 0xff;
          }
          return ctx.transfer(buf, [buf]);
        },
        boom: () => {
          throw new Error("deliberate cpu failure");
        },
      },
    });

    try {
      assert.deepEqual(pool.stats(), { size: 2, active: 0, queued: 0, idle: 2 });

      // 12 concurrent tasks across 2 workers
      const fibResults = await Promise.all(
        Array.from({ length: 12 }, (_, i) => pool.run("fib", i + 10)),
      );
      for (const r of fibResults) {
        assert.equal(r.ok, true);
      }
      assert.equal(fibResults[0]!.ok && fibResults[0]!.value, 55);

      // Zero-copy ArrayBuffer transfer on input AND output
      const input = new Uint8Array([0x01, 0x02, 0xaa, 0xfe]);
      const ab = input.buffer;
      const xorRes = await pool.run("xorBuffer", ab, { transfer: [ab] });
      // Input ArrayBuffer is neutered (byteLength === 0) proving zero-copy transfer!
      assert.equal(ab.byteLength, 0);
      assert.equal(xorRes.ok, true);
      if (xorRes.ok) {
        assert.deepEqual([...new Uint8Array(xorRes.value)], [0xfe, 0xfd, 0x55, 0x01]);
      }

      // Error handling: unknown task & throwing task
      const missing = await pool.run("doesNotExist" as "fib", 1);
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.equal(missing.error.code, "TASK_NOT_FOUND");

      const failed = await pool.run("boom", undefined);
      assert.equal(failed.ok, false);
      if (!failed.ok) {
        assert.equal(failed.error.code, "TASK_FAILED");
        assert.ok(failed.error.message.includes("deliberate cpu failure"));
      }

      assert.deepEqual(pool.stats(), { size: 2, active: 0, queued: 0, idle: 2 });
    } finally {
      await pool.close(2_000);
    }

    const afterClose = await pool.run("fib", 5);
    assert.equal(afterClose.ok, false);
    if (!afterClose.ok) assert.equal(afterClose.error.code, "POOL_CLOSED");
  });

  it("enforces maxQueue backpressure and recovers worker threads after per-task timeoutMs", async () => {
    const pool = createCpuPool({
      size: 1,
      maxQueue: 1,
      tasks: {
        spin: (ms: number): number => {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            // busy spin
          }
          return ms;
        },
        echo: (v: string): string => v,
      },
    });

    try {
      // 1 active + 1 queued + 1 rejected immediately with QUEUE_FULL
      const p1 = pool.run("spin", 120);
      const p2 = pool.run("spin", 60);
      assert.deepEqual(pool.stats(), { size: 1, active: 1, queued: 1, idle: 0 });

      const p3 = await pool.run("echo", "overflow");
      assert.equal(p3.ok, false);
      if (!p3.ok) assert.equal(p3.error.code, "QUEUE_FULL");

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);

      // Timeout a wedged task, verify TIMEOUT error and automatic worker replacement
      const started = Date.now();
      const timedOut = await pool.run("spin", 5_000, { timeoutMs: 80 });
      const elapsed = Date.now() - started;
      assert.equal(timedOut.ok, false);
      if (!timedOut.ok) assert.equal(timedOut.error.code, "TIMEOUT");
      assert.ok(elapsed < 2_000, `expected fast timeout, got ${elapsed}ms`);

      // Pool slot is immediately usable again with a fresh worker
      const recovered = await pool.run("echo", "recovered");
      assert.equal(recovered.ok, true);
      if (recovered.ok) assert.equal(recovered.value, "recovered");
    } finally {
      await pool.close(2_000);
    }
  });

  it("supports dedicated workerScript modules via defineCpuWorkerTasks", async () => {
    const pool = createCpuPool({
      size: 2,
      workerScript: new URL("./fixtures/cpu-worker.ts", import.meta.url),
    });

    try {
      const hashRes = await pool.run<string, string>("sha256", "seroni");
      assert.equal(hashRes.ok, true);
      if (hashRes.ok) {
        assert.equal(hashRes.value.length, 64);
      }

      const buf = new Uint8Array([5, 10, 20, 40]).buffer;
      const doubled = await pool.run<ArrayBuffer, { byteLength: number; buffer: ArrayBuffer }>(
        "doubleBytes",
        buf,
        { transfer: [buf] },
      );
      assert.equal(buf.byteLength, 0);
      assert.equal(doubled.ok, true);
      if (doubled.ok) {
        assert.equal(doubled.value.byteLength, 4);
        assert.deepEqual([...new Uint8Array(doubled.value.buffer)], [10, 20, 40, 80]);
      }
    } finally {
      await pool.close(2_000);
    }
  });
});
