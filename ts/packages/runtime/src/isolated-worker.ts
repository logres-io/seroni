import { spawn } from "node:child_process";
import {
  Worker,
  parentPort,
  workerData as currentWorkerData,
  type TransferListItem,
} from "node:worker_threads";
import {
  err,
  ok,
  startupError,
  type Result,
  type StartupError,
} from "@seroni/core";
import { buildBunSpawnCommand } from "./cluster.ts";
import {
  ENV_WORKER_ROLE,
  shouldRunBackgroundWorker,
  type BackgroundWorkerPolicy,
} from "./topology.ts";

export const ISOLATED_READY_TYPE = "seroni:ready" as const;
export const ISOLATED_SHUTDOWN_TYPE = "seroni:shutdown" as const;

export type IsolatedWorkerMode = "thread" | "process";

export interface IsolatedThreadWorkerOptions {
  readonly mode?: "thread";
  readonly name?: string;
  /** File path or `file:` URL to the worker module. Mutually exclusive with `script`. */
  readonly entry?: string | URL;
  /** Inline JavaScript worker source executed with `{ eval: true }`. Mutually exclusive with `entry`. */
  readonly script?: string;
  /** Structured-cloneable payload exposed to the worker via `workerData`. */
  readonly workerData?: unknown;
  /** Environment variables for the worker thread. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** When true, waits for the worker to emit `{ type: "seroni:ready" }` before resolving. */
  readonly waitForReady?: boolean;
  /** Timeout in milliseconds when `waitForReady` is true (default `10_000`). */
  readonly readyTimeoutMs?: number;
}

export interface IsolatedProcessWorkerOptions {
  readonly mode: "process";
  readonly name?: string;
  /** Optional script path to run; when omitted, re-executes the current executable with `SERONI_WORKER_ROLE`. */
  readonly entry?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdio?: "inherit" | "ignore";
}

export type IsolatedWorkerOptions =
  | IsolatedThreadWorkerOptions
  | IsolatedProcessWorkerOptions;

export interface IsolatedWorkerExit {
  readonly exitCode: number;
  readonly error?: Error;
}

export interface IsolatedWorkerHandle {
  readonly mode: IsolatedWorkerMode;
  readonly name: string;
  readonly threadId?: number;
  readonly pid?: number;
  readonly running: boolean;
  postMessage(message: unknown, transfer?: readonly TransferListItem[]): void;
  onMessage(listener: (message: unknown) => void): () => void;
  waitForExit(): Promise<IsolatedWorkerExit>;
  stop(drainMs?: number): Promise<void>;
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
      stdout?: "inherit" | "ignore";
      stderr?: "inherit" | "ignore";
    },
  ): BunSubprocess;
}

function getBunGlobal(): BunGlobal | undefined {
  const g = globalThis as { Bun?: BunGlobal };
  return g.Bun && typeof g.Bun.spawn === "function" ? g.Bun : undefined;
}

function mergeEnv(
  extra: Readonly<Record<string, string | undefined>> | undefined,
  roleName: string,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {
    ...process.env,
    [ENV_WORKER_ROLE]: roleName,
  };
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) {
        delete merged[k];
      } else {
        merged[k] = v;
      }
    }
  }
  return merged;
}

function isReadySignal(msg: unknown): boolean {
  return (
    typeof msg === "object" &&
    msg !== null &&
    (msg as { readonly type?: unknown }).type === ISOLATED_READY_TYPE
  );
}

/**
 * Launches a dedicated background or outbox worker isolated on its own OS thread
 * (`node:worker_threads`) or dedicated child process, keeping HTTP event loops
 * completely unaffected by background job spikes.
 */
export async function runIsolatedWorker(
  options: IsolatedWorkerOptions,
): Promise<Result<IsolatedWorkerHandle, StartupError>> {
  const name = options.name ?? "isolated-worker";

  if (options.mode === "process") {
    const env = mergeEnv(options.env, name);
    const stdioMode = options.stdio ?? "inherit";
    const bunGlobal = getBunGlobal();

    try {
      if (bunGlobal) {
        const cmd = buildBunSpawnCommand({
          ...(options.entry !== undefined ? { exec: options.entry } : {}),
          ...(options.args !== undefined ? { args: options.args } : {}),
        });
        const proc = bunGlobal.spawn(cmd, {
          env,
          stdout: stdioMode,
          stderr: stdioMode,
        });
        let alive = true;
        const exitPromise = proc.exited.then<IsolatedWorkerExit>((code) => {
          alive = false;
          return { exitCode: typeof code === "number" ? code : 1 };
        });

        return ok({
          mode: "process",
          name,
          pid: proc.pid,
          get running(): boolean {
            return alive;
          },
          postMessage(): void {
            // Process mode communicates via OS signals / external channels
          },
          onMessage(): () => void {
            return () => {};
          },
          waitForExit: () => exitPromise,
          async stop(drainMs = 10_000): Promise<void> {
            if (!alive) return;
            try {
              proc.kill("SIGTERM");
            } catch {
              return;
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            let timedOut = false;
            try {
              await Promise.race([
                exitPromise,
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
            if (timedOut && alive) {
              try {
                proc.kill("SIGKILL");
              } catch {
                // ignore
              }
              await exitPromise;
            }
          },
        });
      }

      const args =
        options.entry !== undefined
          ? [...process.execArgv, options.entry, ...(options.args ?? [])]
          : [...process.execArgv, ...(options.args ?? process.argv.slice(1))];
      const child = spawn(process.execPath, args, {
        env,
        stdio: stdioMode === "ignore" ? "ignore" : "inherit",
      });
      let alive = true;
      const exitPromise = new Promise<IsolatedWorkerExit>((resolve) => {
        child.once("error", (error) => {
          alive = false;
          resolve({ exitCode: 1, error });
        });
        child.once("exit", (code) => {
          alive = false;
          resolve({ exitCode: code ?? 0 });
        });
      });

      return ok({
        mode: "process",
        name,
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
        get running(): boolean {
          return alive;
        },
        postMessage(): void {
          // Process mode communicates via OS signals / external channels
        },
        onMessage(): () => void {
          return () => {};
        },
        waitForExit: () => exitPromise,
        async stop(drainMs = 10_000): Promise<void> {
          if (!alive) return;
          try {
            child.kill("SIGTERM");
          } catch {
            return;
          }
          let timer: ReturnType<typeof setTimeout> | undefined;
          let timedOut = false;
          try {
            await Promise.race([
              exitPromise,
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
          if (timedOut && alive) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            await exitPromise;
          }
        },
      });
    } catch (e: unknown) {
      return err(
        startupError([
          `failed to spawn isolated process worker '${name}': ${e instanceof Error ? e.message : String(e)}`,
        ]),
      );
    }
  }

  // ── Thread mode (`node:worker_threads`) ─────────────────────────────────────
  if (options.entry === undefined && options.script === undefined) {
    return err(
      startupError([
        `isolated thread worker '${name}' requires either 'entry' or 'script'`,
      ]),
    );
  }
  if (options.entry !== undefined && options.script !== undefined) {
    return err(
      startupError([
        `isolated thread worker '${name}' cannot specify both 'entry' and 'script'`,
      ]),
    );
  }

  let worker: Worker;
  try {
    const workerOpts = {
      ...(options.script !== undefined ? { eval: true } : {}),
      ...(options.workerData !== undefined ? { workerData: options.workerData } : {}),
      ...(options.env !== undefined ? { env: mergeEnv(options.env, name) } : {}),
    };
    const target = options.script !== undefined ? options.script : options.entry!;
    worker = new Worker(target, workerOpts);
  } catch (e: unknown) {
    return err(
      startupError([
        `failed to start isolated thread worker '${name}': ${e instanceof Error ? e.message : String(e)}`,
      ]),
    );
  }

  let alive = true;
  let lastError: Error | undefined;
  const listeners = new Set<(msg: unknown) => void>();

  worker.on("message", (msg: unknown) => {
    for (const listener of listeners) {
      listener(msg);
    }
  });
  worker.on("error", (e: Error) => {
    lastError = e;
  });

  const exitPromise = new Promise<IsolatedWorkerExit>((resolve) => {
    worker.once("exit", (exitCode: number) => {
      alive = false;
      resolve(lastError ? { exitCode, error: lastError } : { exitCode });
    });
  });

  if (options.waitForReady) {
    const readyTimeoutMs = options.readyTimeoutMs ?? 10_000;
    const readyRes = await new Promise<Result<void, StartupError>>((resolve) => {
      let settled = false;
      const done = (r: Result<void, StartupError>): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        listeners.delete(onMsg);
        resolve(r);
      };

      const onMsg = (msg: unknown): void => {
        if (isReadySignal(msg)) {
          done(ok(undefined));
        }
      };
      listeners.add(onMsg);

      const timer = setTimeout(() => {
        done(
          err(
            startupError([
              `isolated thread worker '${name}' did not signal ready within ${readyTimeoutMs}ms`,
            ]),
          ),
        );
      }, readyTimeoutMs);

      void exitPromise.then((exit) => {
        done(
          err(
            startupError([
              `isolated thread worker '${name}' exited before ready (code=${exit.exitCode}${
                exit.error ? `: ${exit.error.message}` : ""
              })`,
            ]),
          ),
        );
      });
    });

    if (!readyRes.ok) {
      if (alive) {
        try {
          await worker.terminate();
        } catch {
          // ignore
        }
      }
      return readyRes;
    }
  }

  return ok({
    mode: "thread",
    name,
    threadId: worker.threadId,
    get running(): boolean {
      return alive;
    },
    postMessage(message: unknown, transfer?: readonly TransferListItem[]): void {
      if (!alive) return;
      if (transfer && transfer.length > 0) {
        worker.postMessage(message, transfer);
      } else {
        worker.postMessage(message);
      }
    },
    onMessage(listener: (message: unknown) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    waitForExit: () => exitPromise,
    async stop(drainMs = 10_000): Promise<void> {
      if (!alive) return;
      try {
        worker.postMessage({ type: ISOLATED_SHUTDOWN_TYPE });
      } catch {
        // ignore if channel already closed
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        await Promise.race([
          exitPromise,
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
      if (timedOut && alive) {
        try {
          await worker.terminate();
        } catch {
          // ignore
        }
        await exitPromise;
      }
    },
  });
}

export interface IsolatedWorkerRuntime<TData = unknown> {
  readonly workerData: TData;
  readonly signal: AbortSignal;
  ready(): void;
  send(message: unknown, transfer?: readonly TransferListItem[]): void;
  onMessage(listener: (message: unknown) => void): () => void;
}

/**
 * Entrypoint helper executed inside a dedicated `runIsolatedWorker({ mode: "thread" })` script.
 * Wires `{ type: "seroni:ready" }` / `{ type: "seroni:shutdown" }` lifecycle handling and runs
 * the returned cleanup callback cleanly before the worker thread exits.
 */
export async function runIsolatedWorkerEntry<TData = unknown>(
  fn: (
    runtime: IsolatedWorkerRuntime<TData>,
  ) => Promise<(() => Promise<void> | void) | void> | (() => Promise<void> | void) | void,
): Promise<void> {
  const port = parentPort;
  if (!port) {
    throw new Error("runIsolatedWorkerEntry must be called inside a worker thread");
  }

  const controller = new AbortController();
  const listeners = new Set<(message: unknown) => void>();
  let cleanup: (() => Promise<void> | void) | void;
  let shuttingDown = false;

  const doShutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    controller.abort();
    try {
      await cleanup?.();
    } finally {
      port.close();
    }
  };

  port.on("message", (msg: unknown) => {
    if (
      typeof msg === "object" &&
      msg !== null &&
      (msg as { readonly type?: unknown }).type === ISOLATED_SHUTDOWN_TYPE
    ) {
      void doShutdown();
      return;
    }
    for (const listener of listeners) {
      listener(msg);
    }
  });

  cleanup = await fn({
    workerData: currentWorkerData as TData,
    signal: controller.signal,
    ready(): void {
      port.postMessage({ type: ISOLATED_READY_TYPE });
    },
    send(message: unknown, transfer?: readonly TransferListItem[]): void {
      if (transfer && transfer.length > 0) {
        port.postMessage(message, transfer);
      } else {
        port.postMessage(message);
      }
    },
    onMessage(listener: (message: unknown) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
}

export interface IsolatedOutboxInlineContext {
  /** Dedicated small DB connection pool size recommended for this outbox worker. */
  readonly dbPoolSize: number;
  /** Aborted when `stop()` is called. */
  readonly signal: AbortSignal;
}

export interface IsolatedOutboxRunnerOptions {
  /** Logical name for this background/outbox worker (default `"outbox-worker"`). */
  readonly name?: string;
  /** Dedicated DB pool cap for background/outbox queries (default `2`, clamped `>= 1`). */
  readonly dbPoolSize?: number;
  /**
   * Cluster execution policy when running inside a multi-worker HTTP cluster:
   * - `"single"` (default): only ONE background/outbox worker runs across the cluster (never N duplicate pollers).
   * - `"dedicated"`: only runs in a dedicated background process or single-worker mode.
   * - `"all"`: opt-in to run in every worker.
   */
  readonly clusterPolicy?: BackgroundWorkerPolicy;
  /** Optional custom environment for cluster policy checks (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * Isolation strategy:
   * - `"thread"`: spawns a dedicated OS thread (`entry` or `script`) with `{ dbPoolSize, ...workerData }`.
   * - `"process"`: spawns a dedicated child process (`entry`).
   * - `"inline"`: runs `run` callback directly (guarded by `clusterPolicy`).
   */
  readonly mode?: "thread" | "process" | "inline";
  readonly entry?: string | URL;
  readonly script?: string;
  readonly args?: readonly string[];
  readonly workerData?: Readonly<Record<string, unknown>>;
  readonly waitForReady?: boolean;
  readonly readyTimeoutMs?: number;
  readonly run?: (
    ctx: IsolatedOutboxInlineContext,
  ) => Promise<(() => Promise<void> | void) | void> | (() => Promise<void> | void) | void;
}

/**
 * Manages a dedicated background / outbox worker with its own small DB pool budget
 * and explicit single-poller guarantees in multi-worker HTTP clusters.
 */
export class IsolatedOutboxRunner {
  readonly #opts: IsolatedOutboxRunnerOptions;
  readonly #name: string;
  readonly #dbPoolSize: number;
  readonly #mode: "thread" | "process" | "inline";
  #handle: IsolatedWorkerHandle | undefined;
  #inlineCleanup: (() => Promise<void> | void) | void = undefined;
  #inlineController: AbortController | undefined;
  #running = false;
  #skipped = false;

  constructor(opts: IsolatedOutboxRunnerOptions) {
    this.#opts = opts;
    this.#name = opts.name ?? "outbox-worker";
    const rawPool = opts.dbPoolSize ?? 2;
    this.#dbPoolSize = Number.isFinite(rawPool) && rawPool >= 1 ? Math.floor(rawPool) : 2;
    this.#mode = opts.mode ?? (opts.entry !== undefined || opts.script !== undefined ? "thread" : "inline");
  }

  get name(): string {
    return this.#name;
  }

  get dbPoolSize(): number {
    return this.#dbPoolSize;
  }

  get mode(): "thread" | "process" | "inline" {
    return this.#mode;
  }

  get running(): boolean {
    if (this.#handle) return this.#handle.running;
    return this.#running;
  }

  /** True when `start()` intentionally skipped launching a duplicate poller on a non-leader HTTP worker. */
  get skipped(): boolean {
    return this.#skipped;
  }

  get handle(): IsolatedWorkerHandle | undefined {
    return this.#handle;
  }

  async start(): Promise<Result<void, StartupError>> {
    if (this.running) return ok(undefined);

    const policy = this.#opts.clusterPolicy ?? "single";
    if (!shouldRunBackgroundWorker(policy, this.#opts.env)) {
      this.#skipped = true;
      return ok(undefined);
    }
    this.#skipped = false;

    if (this.#mode === "inline") {
      if (!this.#opts.run) {
        return err(
          startupError([
            `IsolatedOutboxRunner '${this.#name}' in inline mode requires a 'run' callback`,
          ]),
        );
      }
      const controller = new AbortController();
      this.#inlineController = controller;
      try {
        this.#inlineCleanup = await this.#opts.run({
          dbPoolSize: this.#dbPoolSize,
          signal: controller.signal,
        });
        this.#running = true;
        return ok(undefined);
      } catch (e: unknown) {
        this.#inlineController = undefined;
        return err(
          startupError([
            `IsolatedOutboxRunner '${this.#name}' failed to start: ${e instanceof Error ? e.message : String(e)}`,
          ]),
        );
      }
    }

    if (this.#mode === "process") {
      const entry =
        this.#opts.entry instanceof URL ? this.#opts.entry.pathname : this.#opts.entry;
      const res = await runIsolatedWorker({
        mode: "process",
        name: this.#name,
        ...(entry !== undefined ? { entry } : {}),
        ...(this.#opts.args !== undefined ? { args: this.#opts.args } : {}),
        env: {
          ...this.#opts.env,
          SERONI_OUTBOX_DB_POOL_SIZE: String(this.#dbPoolSize),
        },
      });
      if (!res.ok) return res;
      this.#handle = res.value;
      this.#running = true;
      return ok(undefined);
    }

    const res = await runIsolatedWorker({
      mode: "thread",
      name: this.#name,
      ...(this.#opts.entry !== undefined ? { entry: this.#opts.entry } : {}),
      ...(this.#opts.script !== undefined ? { script: this.#opts.script } : {}),
      workerData: {
        ...(this.#opts.workerData ?? {}),
        dbPoolSize: this.#dbPoolSize,
      },
      ...(this.#opts.env !== undefined ? { env: this.#opts.env } : {}),
      ...(this.#opts.waitForReady !== undefined ? { waitForReady: this.#opts.waitForReady } : {}),
      ...(this.#opts.readyTimeoutMs !== undefined
        ? { readyTimeoutMs: this.#opts.readyTimeoutMs }
        : {}),
    });
    if (!res.ok) return res;
    this.#handle = res.value;
    this.#running = true;
    return ok(undefined);
  }

  async stop(drainMs = 10_000): Promise<void> {
    if (this.#handle) {
      const h = this.#handle;
      this.#handle = undefined;
      this.#running = false;
      await h.stop(drainMs);
      return;
    }
    if (this.#running) {
      this.#running = false;
      this.#inlineController?.abort();
      this.#inlineController = undefined;
      const cleanup = this.#inlineCleanup;
      this.#inlineCleanup = undefined;
      await cleanup?.();
    }
  }
}
