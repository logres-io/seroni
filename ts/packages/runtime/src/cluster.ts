import cluster from "node:cluster";
import {
  err,
  noopLogger,
  ok,
  startupError,
  type Logger,
  type Result,
  type StartupError,
} from "@seroni/core";
import type { AppHandler, ListenOptions, ListeningServer, ServerAdapter } from "@seroni/http";
import {
  ENV_WORKER_COUNT,
  ENV_WORKER_ID,
  ENV_WORKER_ROLE,
  getClusterWorkerInfo,
  resolveWorkerCount,
  splitPoolSize,
  type WorkerSpec,
} from "./topology.ts";

export interface ClusterWorkerContext {
  /** 1-based HTTP worker id (`1..workerCount`). Always `1` in single-worker mode. */
  readonly workerId: number;
  /** Total number of HTTP workers (`1` in single-worker mode). */
  readonly workerCount: number;
  /** True when running as one of multiple HTTP workers (`workerCount > 1`). */
  readonly isClustered: boolean;
  /** True when `workerCount > 1` so HTTP adapters enable `SO_REUSEPORT` / shared listening. */
  readonly reusePort: boolean;
  /** Aborted when the worker begins graceful shutdown (`SIGINT` / `SIGTERM` / `stop()`). */
  readonly signal: AbortSignal;
  /** Computes this worker's DB pool size from the total process-wide budget. */
  splitPoolSize(totalPoolMax: number): number;
}

export interface ClusterBackgroundContext {
  /** Total number of HTTP workers in the cluster. */
  readonly workerCount: number;
  /** True when running isolated from HTTP worker event loops (`workerCount > 1`). */
  readonly isIsolated: boolean;
  /** Aborted when shutting down. */
  readonly signal: AbortSignal;
}

export interface ClusterWorkerHandle {
  close(drainMs?: number): Promise<void> | void;
}

export type ClusterBackgroundIsolation = "process" | "primary";

export interface RunClusterOptions {
  /** `"auto"` (container-aware CPU count) or positive integer. Defaults to `1`. */
  readonly workers?: WorkerSpec;
  /** Optional upper bound on resolved worker count. */
  readonly maxWorkers?: number;
  /** Graceful shutdown drain timeout in milliseconds (default `10_000`). */
  readonly drainTimeoutMs?: number;
  /** Optional logger for primary / worker lifecycle events. */
  readonly logger?: Logger;
  /**
   * Optional explicit script path to execute for spawned workers.
   * Defaults to re-executing the current process (works with `node`, `bun run`, and `bun build --compile`).
   */
  readonly exec?: string;
  /** Optional CLI arguments passed to spawned workers. */
  readonly args?: readonly string[];
  /** Extra environment variables passed to spawned workers. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * HTTP worker entrypoint. Runs inline on the main thread when `workers <= 1`,
   * or inside each of the `N` spawned HTTP worker processes when `workers > 1`.
   */
  readonly worker: (
    ctx: ClusterWorkerContext,
  ) => Promise<ClusterWorkerHandle | void> | ClusterWorkerHandle | void;
  /**
   * Optional background/outbox worker entrypoint.
   * In single-worker mode (`workers <= 1`), runs inline alongside `worker`.
   * In multi-worker mode (`workers > 1`), runs ONCE in a dedicated isolated background
   * worker process (`backgroundIsolation: "process"`, default) or in the primary supervisor
   * (`backgroundIsolation: "primary"`), never duplicated across HTTP workers.
   */
  readonly background?: (
    ctx: ClusterBackgroundContext,
  ) => Promise<ClusterWorkerHandle | void> | ClusterWorkerHandle | void;
  /** Where `background` runs when `workers > 1`. Defaults to `"process"`. */
  readonly backgroundIsolation?: ClusterBackgroundIsolation;
  /** Install `SIGINT`/`SIGTERM` handlers automatically (default `true`). */
  readonly handleSignals?: boolean;
  /**
   * Call `process.exit(code)` on signal shutdown or when all HTTP workers crash (default `true`).
   * Set to `false` when embedding in tests or custom supervisors.
   */
  readonly exitOnShutdown?: boolean;
}

export interface ClusterExit {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly reason: "shutdown" | "all-workers-crashed";
}

export interface ClusterHandle {
  readonly mode: "single" | "primary" | "worker" | "background";
  readonly workerId: number;
  readonly workerCount: number;
  readonly pids: readonly number[];
  readonly backgroundPid?: number;
  waitForExit(): Promise<ClusterExit>;
  stop(drainMs?: number): Promise<void>;
}

export interface ServeClusterApp {
  readonly handler: AppHandler;
  readonly beginDrain?: () => void;
  readonly close?: () => Promise<void> | void;
}

export interface ServeClusterOptions {
  readonly workers?: WorkerSpec;
  readonly maxWorkers?: number;
  readonly drainTimeoutMs?: number;
  readonly listen: ListenOptions;
  readonly adapter?: () => ServerAdapter;
  readonly createHandler: (
    ctx: ClusterWorkerContext,
  ) => Promise<ServeClusterApp> | ServeClusterApp;
  readonly background?: RunClusterOptions["background"];
  readonly backgroundIsolation?: ClusterBackgroundIsolation;
  readonly logger?: Logger;
  readonly onListen?: (server: ListeningServer, ctx: ClusterWorkerContext) => void;
  readonly exec?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly handleSignals?: boolean;
  readonly exitOnShutdown?: boolean;
}

interface BunSubprocess {
  readonly pid: number;
  readonly exited: Promise<number>;
  kill(signal?: NodeJS.Signals | number): void;
}

interface BunGlobal {
  spawn(
    cmd: string[],
    opts: {
      env?: Record<string, string | undefined>;
      stdout?: "inherit" | "pipe" | "ignore";
      stderr?: "inherit" | "pipe" | "ignore";
    },
  ): BunSubprocess;
}

interface ManagedChild {
  readonly role: "http" | "background";
  readonly workerId: number;
  readonly pid: number;
  alive: boolean;
  readonly exited: Promise<number>;
  kill(signal: NodeJS.Signals): void;
}

function getBunGlobal(): BunGlobal | undefined {
  const g = globalThis as { Bun?: BunGlobal };
  return g.Bun && typeof g.Bun.spawn === "function" ? g.Bun : undefined;
}

/**
 * Detects whether the current process is a `bun build --compile` standalone executable.
 */
export function isBunStandaloneBinary(argv: readonly string[] = process.argv): boolean {
  const entry = argv[1];
  if (typeof entry !== "string") return false;
  return (
    entry.startsWith("/$bunfs/") ||
    entry.startsWith("B:\\~BUN\\") ||
    entry.startsWith("B:/~BUN/")
  );
}

/**
 * Builds the argv command array to spawn a worker process on Bun, handling
 * both `bun run` and `bun build --compile --bytecode` standalone executables.
 */
export function buildBunSpawnCommand(
  opts?: { readonly exec?: string; readonly args?: readonly string[] },
  execPath: string = process.execPath,
  execArgv: readonly string[] = process.execArgv,
  argv: readonly string[] = process.argv,
): string[] {
  if (opts?.exec !== undefined) {
    return [execPath, opts.exec, ...(opts.args ?? [])];
  }
  if (isBunStandaloneBinary(argv)) {
    return [execPath, ...(opts?.args ?? argv.slice(2))];
  }
  return [execPath, ...execArgv, ...(opts?.args ?? argv.slice(1))];
}

function buildChildEnv(
  extra: Readonly<Record<string, string | undefined>> | undefined,
  overrides: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...process.env };
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) {
        delete merged[k];
      } else {
        merged[k] = v;
      }
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) {
      delete merged[k];
    } else {
      merged[k] = v;
    }
  }
  return merged;
}

function spawnManagedChild(
  role: "http" | "background",
  workerId: number,
  env: Record<string, string | undefined>,
  opts: { readonly exec?: string; readonly args?: readonly string[] },
  bunGlobal: BunGlobal | undefined,
): ManagedChild {
  if (bunGlobal) {
    const cmd = buildBunSpawnCommand(opts);
    const proc = bunGlobal.spawn(cmd, {
      env,
      stdout: "inherit",
      stderr: "inherit",
    });
    const child: ManagedChild = {
      role,
      workerId,
      pid: proc.pid,
      alive: true,
      exited: proc.exited.then((code) => {
        child.alive = false;
        return typeof code === "number" ? code : 1;
      }),
      kill(signal: NodeJS.Signals) {
        if (!child.alive) return;
        try {
          proc.kill(signal);
        } catch {
          // Process already exited
        }
      },
    };
    return child;
  }

  // Node.js path: use node:cluster so both uWebSockets.js (SO_REUSEPORT) and
  // node:http (cluster shared socket IPC) work seamlessly across macOS & Linux.
  const worker = cluster.fork(env);
  const pid = worker.process.pid ?? 0;
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((res) => {
    resolveExit = res;
  });

  const child: ManagedChild = {
    role,
    workerId,
    pid,
    alive: true,
    exited,
    kill(signal: NodeJS.Signals) {
      if (!child.alive) return;
      try {
        worker.process.kill(signal);
      } catch {
        // Process already exited
      }
    },
  };

  worker.once("exit", (code, sig) => {
    child.alive = false;
    if (typeof code === "number") {
      resolveExit(code);
    } else {
      resolveExit(sig ? 0 : 1);
    }
  });

  return child;
}

/**
 * Runs a Seroni application in single-worker (zero overhead) or multi-core clustered mode.
 *
 * - When `workers <= 1` (or when already executing inside a spawned worker process),
 *   invokes `options.worker` directly on the current thread with zero spawning overhead.
 * - When primary and `workers > 1`: spawns `N` HTTP worker processes (setting
 *   `SERONI_HTTP_WORKER_ID=1..N`, `SERONI_HTTP_WORKER_COUNT=N`, `SERONI_WORKER_ROLE=http`),
 *   optionally spawns a single isolated background/outbox worker (`SERONI_WORKER_ROLE=background`),
 *   forwards `SIGINT`/`SIGTERM` cleanly with a drain timeout, and exits non-zero if all HTTP workers crash.
 */
export async function runCluster(
  options: RunClusterOptions,
): Promise<Result<ClusterHandle, StartupError>> {
  const logger = options.logger ?? noopLogger();
  const drainTimeoutMs = options.drainTimeoutMs ?? 10_000;
  const handleSignals = options.handleSignals ?? true;
  const exitOnShutdown = options.exitOnShutdown ?? true;

  const info = getClusterWorkerInfo();

  // ── 1. Spawned dedicated background worker process ──────────────────────────
  if (info.role === "background") {
    const controller = new AbortController();
    let resolveExit!: (exit: ClusterExit) => void;
    const exitPromise = new Promise<ClusterExit>((res) => {
      resolveExit = res;
    });

    const bgCtx: ClusterBackgroundContext = {
      workerCount: info.workerCount,
      isIsolated: true,
      signal: controller.signal,
    };

    let bgHandle: ClusterWorkerHandle | void;
    try {
      bgHandle = options.background ? await options.background(bgCtx) : undefined;
    } catch (e: unknown) {
      return err(
        startupError([
          `background worker failed to start: ${e instanceof Error ? e.message : String(e)}`,
        ]),
      );
    }

    let stopping: Promise<void> | undefined;
    const onSigInt = (): void => {
      void shutdown(true);
    };
    const onSigTerm = (): void => {
      void shutdown(true);
    };

    const detachSignals = (): void => {
      if (handleSignals) {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
      }
    };

    const shutdown = (fromSignal: boolean, drainMs = drainTimeoutMs): Promise<void> => {
      if (stopping) return stopping;
      stopping = (async () => {
        detachSignals();
        controller.abort();
        try {
          await bgHandle?.close(drainMs);
        } catch (e: unknown) {
          logger.error("background worker close failed", {
            error: e instanceof Error ? e.message : String(e),
          });
        }
        resolveExit({ ok: true, exitCode: 0, reason: "shutdown" });
        if (fromSignal && exitOnShutdown) {
          process.exit(0);
        }
      })();
      return stopping;
    };

    if (handleSignals) {
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);
    }

    return ok({
      mode: "background",
      workerId: 0,
      workerCount: info.workerCount,
      pids: [process.pid],
      backgroundPid: process.pid,
      waitForExit: () => exitPromise,
      stop: (drainMs?: number) => shutdown(false, drainMs ?? drainTimeoutMs),
    });
  }

  // ── 2. Spawned HTTP worker process OR single-worker inline mode ─────────────
  const resolvedCount =
    info.role === "http"
      ? info.workerCount
      : resolveWorkerCount(options.workers, options.maxWorkers);

  if (info.role === "http" || resolvedCount <= 1) {
    const isSpawnedHttpWorker = info.role === "http";
    const workerId = isSpawnedHttpWorker ? info.workerId : 1;
    const workerCount = isSpawnedHttpWorker ? info.workerCount : 1;
    const isClustered = workerCount > 1;

    const controller = new AbortController();
    let resolveExit!: (exit: ClusterExit) => void;
    const exitPromise = new Promise<ClusterExit>((res) => {
      resolveExit = res;
    });

    const workerCtx: ClusterWorkerContext = {
      workerId,
      workerCount,
      isClustered,
      reusePort: isClustered,
      signal: controller.signal,
      splitPoolSize: (totalPoolMax: number) => splitPoolSize(totalPoolMax, workerCount),
    };

    let workerHandle: ClusterWorkerHandle | void = undefined;
    let bgHandle: ClusterWorkerHandle | void = undefined;
    try {
      workerHandle = await options.worker(workerCtx);
      // In single-worker mode, also run the background callback inline if provided.
      if (!isSpawnedHttpWorker && options.background) {
        bgHandle = await options.background({
          workerCount: 1,
          isIsolated: false,
          signal: controller.signal,
        });
      }
    } catch (e: unknown) {
      try {
        await workerHandle?.close(drainTimeoutMs);
      } catch {
        // best-effort cleanup
      }
      return err(
        startupError([
          `HTTP worker ${workerId} failed to start: ${e instanceof Error ? e.message : String(e)}`,
        ]),
      );
    }

    let stopping: Promise<void> | undefined;
    const onSigInt = (): void => {
      void shutdown(true);
    };
    const onSigTerm = (): void => {
      void shutdown(true);
    };

    const detachSignals = (): void => {
      if (handleSignals) {
        process.off("SIGINT", onSigInt);
        process.off("SIGTERM", onSigTerm);
      }
    };

    const shutdown = (fromSignal: boolean, drainMs = drainTimeoutMs): Promise<void> => {
      if (stopping) return stopping;
      stopping = (async () => {
        detachSignals();
        controller.abort();
        try {
          await bgHandle?.close(drainMs);
        } catch (e: unknown) {
          logger.error("background worker close failed", {
            error: e instanceof Error ? e.message : String(e),
          });
        }
        try {
          await workerHandle?.close(drainMs);
        } catch (e: unknown) {
          logger.error("HTTP worker close failed", {
            worker_id: workerId,
            error: e instanceof Error ? e.message : String(e),
          });
        }
        resolveExit({ ok: true, exitCode: 0, reason: "shutdown" });
        if (fromSignal && exitOnShutdown) {
          process.exit(0);
        }
      })();
      return stopping;
    };

    if (handleSignals) {
      process.on("SIGINT", onSigInt);
      process.on("SIGTERM", onSigTerm);
    }

    return ok({
      mode: isSpawnedHttpWorker ? "worker" : "single",
      workerId,
      workerCount,
      pids: [process.pid],
      waitForExit: () => exitPromise,
      stop: (drainMs?: number) => shutdown(false, drainMs ?? drainTimeoutMs),
    });
  }

  // ── 3. Primary supervisor mode (workers > 1) ────────────────────────────────
  const bunGlobal = getBunGlobal();
  if (!bunGlobal && (options.exec !== undefined || options.args !== undefined)) {
    const primarySettings: { exec?: string; args?: string[] } = {};
    if (options.exec !== undefined) primarySettings.exec = options.exec;
    if (options.args !== undefined) primarySettings.args = [...options.args];
    cluster.setupPrimary(primarySettings);
  }

  const spawnOpts: { readonly exec?: string; readonly args?: readonly string[] } = {
    ...(options.exec !== undefined ? { exec: options.exec } : {}),
    ...(options.args !== undefined ? { args: options.args } : {}),
  };

  const httpChildren: ManagedChild[] = [];
  let bgChild: ManagedChild | undefined;
  let primaryBgHandle: ClusterWorkerHandle | void;
  const primaryBgController = new AbortController();

  try {
    for (let i = 1; i <= resolvedCount; i++) {
      const workerEnv = buildChildEnv(options.env, {
        [ENV_WORKER_ROLE]: "http",
        [ENV_WORKER_ID]: String(i),
        [ENV_WORKER_COUNT]: String(resolvedCount),
      });
      httpChildren.push(spawnManagedChild("http", i, workerEnv, spawnOpts, bunGlobal));
    }

    if (options.background) {
      const bgIsolation = options.backgroundIsolation ?? "process";
      if (bgIsolation === "primary") {
        primaryBgHandle = await options.background({
          workerCount: resolvedCount,
          isIsolated: true,
          signal: primaryBgController.signal,
        });
      } else {
        const bgEnv = buildChildEnv(options.env, {
          [ENV_WORKER_ROLE]: "background",
          [ENV_WORKER_ID]: undefined,
          [ENV_WORKER_COUNT]: String(resolvedCount),
        });
        bgChild = spawnManagedChild("background", 0, bgEnv, spawnOpts, bunGlobal);
      }
    }
  } catch (e: unknown) {
    for (const c of httpChildren) c.kill("SIGTERM");
    bgChild?.kill("SIGTERM");
    return err(
      startupError([
        `cluster primary failed to spawn workers: ${e instanceof Error ? e.message : String(e)}`,
      ]),
    );
  }

  logger.info("cluster primary started", {
    workers: resolvedCount,
    pids: httpChildren.map((c) => c.pid),
    ...(bgChild ? { background_pid: bgChild.pid } : {}),
  });

  let shuttingDown = false;
  let aliveHttpWorkers = httpChildren.length;
  let lastNonZeroExit = 1;
  let resolveExit!: (exit: ClusterExit) => void;
  const exitPromise = new Promise<ClusterExit>((res) => {
    resolveExit = res;
  });

  let stopPromise: Promise<void> | undefined;

  const onSigInt = (): void => {
    void stopCluster("SIGINT", drainTimeoutMs, true);
  };
  const onSigTerm = (): void => {
    void stopCluster("SIGTERM", drainTimeoutMs, true);
  };

  const detachSignals = (): void => {
    if (handleSignals) {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    }
  };

  const terminateChildren = async (
    signal: NodeJS.Signals,
    drainMs: number,
  ): Promise<void> => {
    const allChildren = bgChild ? [...httpChildren, bgChild] : [...httpChildren];
    for (const child of allChildren) {
      child.kill(signal);
    }

    primaryBgController.abort();
    const bgClosePromise = (async () => {
      try {
        await primaryBgHandle?.close(drainMs);
      } catch (e: unknown) {
        logger.error("primary background worker close failed", {
          error: e instanceof Error ? e.message : String(e),
        });
      }
    })();

    const allExited = Promise.all([
      bgClosePromise,
      ...allChildren.map((c) => c.exited),
    ]).then(() => undefined);

    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        allExited,
        new Promise<void>((res) => {
          timer = setTimeout(() => {
            timedOut = true;
            res();
          }, drainMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (timedOut) {
      for (const child of allChildren) {
        if (child.alive) {
          child.kill("SIGKILL");
        }
      }
      await Promise.race([
        Promise.all(allChildren.map((c) => c.exited)),
        new Promise<void>((res) => {
          const forceTimer = setTimeout(res, 1000);
          if (typeof forceTimer.unref === "function") forceTimer.unref();
        }),
      ]);
    }
  };

  const stopCluster = (
    signal: NodeJS.Signals,
    drainMs: number,
    fromSignal: boolean,
  ): Promise<void> => {
    if (stopPromise) return stopPromise;
    shuttingDown = true;
    detachSignals();
    stopPromise = (async () => {
      await terminateChildren(signal, drainMs);
      resolveExit({ ok: true, exitCode: 0, reason: "shutdown" });
      if (fromSignal && exitOnShutdown) {
        process.exit(0);
      }
    })();
    return stopPromise;
  };

  if (handleSignals) {
    process.on("SIGINT", onSigInt);
    process.on("SIGTERM", onSigTerm);
  }

  for (const child of httpChildren) {
    void child.exited.then(async (code) => {
      if (shuttingDown) return;
      if (code !== 0) {
        lastNonZeroExit = code;
      }
      aliveHttpWorkers--;
      logger.error("cluster HTTP worker exited unexpectedly", {
        worker_id: child.workerId,
        pid: child.pid,
        exit_code: code,
        remaining_workers: aliveHttpWorkers,
      });
      if (aliveHttpWorkers <= 0) {
        shuttingDown = true;
        detachSignals();
        await terminateChildren("SIGTERM", Math.min(drainTimeoutMs, 2_000));
        const finalCode = lastNonZeroExit !== 0 ? lastNonZeroExit : 1;
        resolveExit({ ok: false, exitCode: finalCode, reason: "all-workers-crashed" });
        if (exitOnShutdown) {
          process.exit(finalCode);
        }
      }
    });
  }

  return ok({
    mode: "primary",
    workerId: 0,
    workerCount: resolvedCount,
    pids: httpChildren.map((c) => c.pid),
    ...(bgChild ? { backgroundPid: bgChild.pid } : {}),
    waitForExit: () => exitPromise,
    stop: (drainMs?: number) => stopCluster("SIGTERM", drainMs ?? drainTimeoutMs, false),
  });
}

/**
 * Internal helper used by `@seroni/runtime` (`bun.ts` and `node.ts`) to expose
 * `serveCluster(options)` with the active runtime's default `ServerAdapter`.
 */
export function serveClusterWithAdapter(
  defaultAdapter: () => ServerAdapter,
  options: ServeClusterOptions,
): Promise<Result<ClusterHandle, StartupError>> {
  const createAdapter = options.adapter ?? defaultAdapter;
  const drainTimeoutMs = options.drainTimeoutMs ?? 10_000;

  return runCluster({
    ...(options.workers !== undefined ? { workers: options.workers } : {}),
    ...(options.maxWorkers !== undefined ? { maxWorkers: options.maxWorkers } : {}),
    drainTimeoutMs,
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
    ...(options.exec !== undefined ? { exec: options.exec } : {}),
    ...(options.args !== undefined ? { args: options.args } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.background !== undefined ? { background: options.background } : {}),
    ...(options.backgroundIsolation !== undefined
      ? { backgroundIsolation: options.backgroundIsolation }
      : {}),
    ...(options.handleSignals !== undefined ? { handleSignals: options.handleSignals } : {}),
    ...(options.exitOnShutdown !== undefined ? { exitOnShutdown: options.exitOnShutdown } : {}),
    worker: async (ctx) => {
      const app = await options.createHandler(ctx);
      const adapter = createAdapter();
      const listenRes = await adapter.listen(app.handler, {
        ...options.listen,
        reusePort: options.listen.reusePort ?? ctx.reusePort,
      });
      if (!listenRes.ok) {
        try {
          await app.close?.();
        } catch {
          // best effort
        }
        throw new Error(listenRes.error.problems.map((p) => p.message).join("; "));
      }
      const server = listenRes.value;
      options.onListen?.(server, ctx);

      return {
        async close(drainMs = drainTimeoutMs): Promise<void> {
          app.beginDrain?.();
          await server.close(drainMs);
          await app.close?.();
        },
      };
    },
  });
}
