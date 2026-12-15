import { Worker, parentPort, type TransferListItem } from "node:worker_threads";
import { err, ok, type Result } from "@seroni/core";
import { detectAvailableCores } from "./topology.ts";

export type CpuPoolErrorCode =
  | "QUEUE_FULL"
  | "TIMEOUT"
  | "POOL_CLOSED"
  | "TASK_NOT_FOUND"
  | "TASK_FAILED"
  | "WORKER_CRASHED";

export interface CpuPoolError {
  readonly kind: "cpu-pool-error";
  readonly code: CpuPoolErrorCode;
  readonly message: string;
  readonly task?: string;
}

export interface CpuTransferResult<T> {
  readonly __seroniTransfer: true;
  readonly value: T;
  readonly transfer: readonly TransferListItem[];
}

export interface CpuTaskContext {
  /** Wraps a return value with transferable objects (e.g. `ArrayBuffer`) for zero-copy return. */
  transfer<T>(value: T, transfer: readonly TransferListItem[]): CpuTransferResult<T>;
}

/**
 * Marks a CPU worker return value for zero-copy transfer back to the caller thread.
 */
export function cpuTransfer<T>(
  value: T,
  transfer: readonly TransferListItem[],
): CpuTransferResult<T> {
  return {
    __seroniTransfer: true,
    value,
    transfer,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type CpuTaskHandler<TIn = any, TOut = any> = (
  payload: TIn,
  ctx: CpuTaskContext,
) => Promise<TOut | CpuTransferResult<TOut>> | TOut | CpuTransferResult<TOut>;

export type CpuTaskMap = Readonly<Record<string, CpuTaskHandler>>;

type UnwrapCpuResult<T> = T extends Promise<infer U>
  ? UnwrapCpuResult<U>
  : T extends CpuTransferResult<infer V>
    ? V
    : T;

type TaskInput<F> = F extends (payload: infer P, ...rest: never[]) => unknown ? P : unknown;
type TaskOutput<F> = F extends (...args: never[]) => infer R ? UnwrapCpuResult<R> : unknown;

export interface CpuRunOptions {
  /** Per-task timeout in milliseconds (overrides pool `defaultTimeoutMs`). */
  readonly timeoutMs?: number;
  /** Zero-copy transferable objects (e.g. `ArrayBuffer`) transferred to the worker thread. */
  readonly transfer?: readonly TransferListItem[];
}

export interface CpuPoolStats {
  /** Configured fixed worker thread count. */
  readonly size: number;
  /** Number of tasks currently executing on worker threads. */
  readonly active: number;
  /** Number of tasks waiting in the FIFO queue. */
  readonly queued: number;
  /** Number of idle worker threads ready for work. */
  readonly idle: number;
}

export interface CpuPoolOptionsBase {
  /** Fixed number of worker threads. Defaults to `Math.max(1, Math.min(detectAvailableCores(), 4))`. */
  readonly size?: number;
  /** Maximum queued tasks waiting for a free worker before returning `QUEUE_FULL`. Defaults to `Math.max(size * 16, 64)`. */
  readonly maxQueue?: number;
  /** Optional default per-task timeout in milliseconds. */
  readonly defaultTimeoutMs?: number;
}

export interface CpuPoolInlineOptions<TTasks extends CpuTaskMap> extends CpuPoolOptionsBase {
  /** Self-contained named CPU task handlers executed inside the worker threads. */
  readonly tasks: TTasks;
  readonly workerScript?: undefined;
}

export interface CpuPoolScriptOptions extends CpuPoolOptionsBase {
  /** Path or `file:` URL to a worker module that calls `defineCpuWorkerTasks(...)`. */
  readonly workerScript: string | URL;
  readonly tasks?: undefined;
}

export type CpuPoolOptions<TTasks extends CpuTaskMap = CpuTaskMap> =
  | CpuPoolInlineOptions<TTasks>
  | CpuPoolScriptOptions;

interface WorkerRequestMsg {
  readonly id: number;
  readonly task: string;
  readonly payload: unknown;
}

interface WorkerResponseMsg {
  readonly id: number;
  readonly ok: boolean;
  readonly value?: unknown;
  readonly errorCode?: "TASK_NOT_FOUND" | "TASK_FAILED";
  readonly errorMessage?: string;
}

interface PendingTask {
  readonly id: number;
  readonly task: string;
  readonly payload: unknown;
  readonly transfer: readonly TransferListItem[] | undefined;
  readonly resolve: (result: Result<unknown, CpuPoolError>) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  settled: boolean;
  dispatched: boolean;
  slotIndex: number;
}

interface QueueNode {
  readonly entry: PendingTask;
  next: QueueNode | undefined;
}

interface WorkerSlot {
  readonly index: number;
  worker: Worker;
  busy: boolean;
  current: PendingTask | undefined;
}

function cpuError(code: CpuPoolErrorCode, message: string, task?: string): CpuPoolError {
  return {
    kind: "cpu-pool-error",
    code,
    message,
    ...(task !== undefined ? { task } : {}),
  };
}

function normalizeTaskFunctionSource(fn: CpuTaskHandler): string {
  const src = fn.toString().trim();
  if (
    src.startsWith("function") ||
    src.startsWith("async function") ||
    src.startsWith("(") ||
    src.startsWith("async (") ||
    src.startsWith("async(")
  ) {
    return src;
  }
  // Shorthand async method: `async foo(...) { ... }`
  if (/^async\s+\*?\s*[A-Za-z_$][\w$]*\s*\(/.test(src)) {
    return src.replace(/^async\s+/, "async function ");
  }
  // Shorthand sync or generator method: `foo(...) { ... }` or `*foo(...) { ... }`
  if (/^\*?\s*[A-Za-z_$][\w$]*\s*\(/.test(src)) {
    return `function ${src}`;
  }
  // Single-parameter arrow function: `x => ...` or `async x => ...`
  return src;
}

function buildInlineWorkerScript(tasks: CpuTaskMap): string {
  const entries: string[] = [];
  for (const [name, fn] of Object.entries(tasks)) {
    entries.push(`${JSON.stringify(name)}: (${normalizeTaskFunctionSource(fn)})`);
  }
  return `
import { parentPort } from "node:worker_threads";

const TASKS = {
${entries.join(",\n")}
};

const CTX = {
  transfer(value, transfer) {
    return { __seroniTransfer: true, value, transfer };
  },
};

parentPort.on("message", async (msg) => {
  const id = msg.id;
  const taskName = msg.task;
  const handler = Object.prototype.hasOwnProperty.call(TASKS, taskName) ? TASKS[taskName] : undefined;
  if (typeof handler !== "function") {
    parentPort.postMessage({
      id,
      ok: false,
      errorCode: "TASK_NOT_FOUND",
      errorMessage: "Unknown CPU task: " + taskName,
    });
    return;
  }
  try {
    const out = await handler(msg.payload, CTX);
    if (out && typeof out === "object" && out.__seroniTransfer === true) {
      const transfer = Array.isArray(out.transfer) ? out.transfer : [];
      parentPort.postMessage({ id, ok: true, value: out.value }, transfer);
    } else if (out instanceof ArrayBuffer) {
      parentPort.postMessage({ id, ok: true, value: out }, [out]);
    } else {
      parentPort.postMessage({ id, ok: true, value: out });
    }
  } catch (e) {
    parentPort.postMessage({
      id,
      ok: false,
      errorCode: "TASK_FAILED",
      errorMessage: e instanceof Error ? e.message : String(e),
    });
  }
});
`;
}

/**
 * Registers named CPU task handlers inside a dedicated `workerScript` module
 * launched by `createCpuPool({ workerScript })`.
 */
export function defineCpuWorkerTasks(tasks: CpuTaskMap): void {
  const port = parentPort;
  if (!port) {
    throw new Error("defineCpuWorkerTasks must be called inside a worker thread");
  }
  const ctx: CpuTaskContext = {
    transfer: cpuTransfer,
  };

  port.on("message", async (msg: WorkerRequestMsg) => {
    const { id, task, payload } = msg;
    const handler = Object.prototype.hasOwnProperty.call(tasks, task) ? tasks[task] : undefined;
    if (typeof handler !== "function") {
      port.postMessage({
        id,
        ok: false,
        errorCode: "TASK_NOT_FOUND",
        errorMessage: `Unknown CPU task: ${task}`,
      } satisfies WorkerResponseMsg);
      return;
    }
    try {
      const out: unknown = await handler(payload, ctx);
      if (
        out !== null &&
        typeof out === "object" &&
        (out as { readonly __seroniTransfer?: unknown }).__seroniTransfer === true
      ) {
        const wrapped = out as CpuTransferResult<unknown>;
        port.postMessage(
          { id, ok: true, value: wrapped.value } satisfies WorkerResponseMsg,
          wrapped.transfer,
        );
      } else if (out instanceof ArrayBuffer) {
        port.postMessage({ id, ok: true, value: out } satisfies WorkerResponseMsg, [out]);
      } else {
        port.postMessage({ id, ok: true, value: out } satisfies WorkerResponseMsg);
      }
    } catch (e: unknown) {
      port.postMessage({
        id,
        ok: false,
        errorCode: "TASK_FAILED",
        errorMessage: e instanceof Error ? e.message : String(e),
      } satisfies WorkerResponseMsg);
    }
  });
}

/**
 * Fixed-size CPU offload worker thread pool with bounded O(1) FIFO queueing,
 * typed `Result` backpressure (`QUEUE_FULL`), per-task timeouts with worker
 * replacement, zero-copy `ArrayBuffer` transfers, and graceful `close()`.
 */
export class CpuWorkerPool<TTasks extends CpuTaskMap = CpuTaskMap> {
  readonly #size: number;
  readonly #maxQueue: number;
  readonly #defaultTimeoutMs: number | undefined;
  readonly #inlineSource: string | undefined;
  readonly #workerScript: string | URL | undefined;

  readonly #slots: WorkerSlot[] = [];
  readonly #idleSlots: WorkerSlot[] = [];
  #queueHead: QueueNode | undefined;
  #queueTail: QueueNode | undefined;

  #nextTaskId = 1;
  #activeCount = 0;
  #queuedCount = 0;
  #closed = false;
  #closePromise: Promise<void> | undefined;
  #drainResolvers: (() => void)[] = [];

  constructor(opts: CpuPoolOptions<TTasks>) {
    const defaultSize = Math.max(1, Math.min(detectAvailableCores(), 4));
    const rawSize = opts.size ?? defaultSize;
    this.#size = Number.isFinite(rawSize) && rawSize >= 1 ? Math.floor(rawSize) : defaultSize;
    const defaultMaxQueue = Math.max(this.#size * 16, 64);
    const rawMaxQueue = opts.maxQueue ?? defaultMaxQueue;
    this.#maxQueue =
      Number.isFinite(rawMaxQueue) && rawMaxQueue >= 0 ? Math.floor(rawMaxQueue) : defaultMaxQueue;
    this.#defaultTimeoutMs = opts.defaultTimeoutMs;

    if (opts.workerScript !== undefined) {
      this.#workerScript = opts.workerScript;
      this.#inlineSource = undefined;
    } else if (opts.tasks !== undefined) {
      this.#inlineSource = buildInlineWorkerScript(opts.tasks);
      this.#workerScript = undefined;
    } else {
      throw new Error("CpuWorkerPool requires either 'tasks' or 'workerScript'");
    }

    for (let i = 0; i < this.#size; i++) {
      const slot = this.#createSlot(i);
      this.#slots.push(slot);
      this.#idleSlots.push(slot);
    }
  }

  /** Returns O(1) pool utilization statistics. */
  stats(): CpuPoolStats {
    return {
      size: this.#size,
      active: this.#activeCount,
      queued: this.#queuedCount,
      idle: this.#idleSlots.length,
    };
  }

  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Executes a named task on a worker thread (type-inferred for inline `tasks`).
   */
  run<K extends keyof TTasks & string>(
    task: K,
    payload: TaskInput<TTasks[K]>,
    opts?: CpuRunOptions,
  ): Promise<Result<TaskOutput<TTasks[K]>, CpuPoolError>>;
  /**
   * Executes a named task on a `workerScript` pool with explicit input/output types.
   */
  run<TIn = unknown, TOut = unknown>(
    task: string,
    payload: TIn,
    opts?: CpuRunOptions,
  ): Promise<Result<TOut, CpuPoolError>>;
  run(
    task: string,
    payload: unknown,
    opts?: CpuRunOptions,
  ): Promise<Result<unknown, CpuPoolError>> {
    if (this.#closed) {
      return Promise.resolve(err(cpuError("POOL_CLOSED", "CPU worker pool is closed", task)));
    }

    const idleSlot = this.#idleSlots.pop();
    if (idleSlot === undefined && this.#queuedCount >= this.#maxQueue) {
      return Promise.resolve(
        err(
          cpuError(
            "QUEUE_FULL",
            `CPU worker pool queue is full (maxQueue=${this.#maxQueue})`,
            task,
          ),
        ),
      );
    }

    const id = this.#nextTaskId++;
    const timeoutMs = opts?.timeoutMs ?? this.#defaultTimeoutMs;

    return new Promise<Result<unknown, CpuPoolError>>((resolve) => {
      const entry: PendingTask = {
        id,
        task,
        payload,
        transfer: opts?.transfer,
        resolve,
        timer: undefined,
        settled: false,
        dispatched: false,
        slotIndex: -1,
      };

      if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.#handleTimeout(entry, timeoutMs);
        }, timeoutMs);
      }

      if (idleSlot !== undefined) {
        this.#dispatch(idleSlot, entry);
      } else {
        this.#enqueue(entry);
      }
    });
  }

  /**
   * Gracefully shuts down the worker pool: immediately rejects queued tasks with `POOL_CLOSED`,
   * waits up to `drainMs` for active tasks to finish, then terminates all worker threads.
   */
  close(drainMs = 5_000): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;

    // Immediately fail all queued (not-yet-started) entries
    while (this.#queueHead !== undefined) {
      const node = this.#queueHead;
      this.#queueHead = node.next;
      const entry = node.entry;
      if (!entry.settled) {
        this.#queuedCount = Math.max(0, this.#queuedCount - 1);
        this.#settle(entry, err(cpuError("POOL_CLOSED", "CPU worker pool closed", entry.task)));
      }
    }
    this.#queueTail = undefined;
    this.#queuedCount = 0;

    this.#closePromise = (async () => {
      if (this.#activeCount > 0 && drainMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            new Promise<void>((res) => {
              this.#drainResolvers.push(res);
            }),
            new Promise<void>((res) => {
              timer = setTimeout(res, drainMs);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }

      // Resolve any remaining active tasks that outlived drainMs
      for (const slot of this.#slots) {
        const current = slot.current;
        if (current && !current.settled) {
          slot.current = undefined;
          slot.busy = false;
          this.#activeCount = Math.max(0, this.#activeCount - 1);
          this.#settle(
            current,
            err(cpuError("POOL_CLOSED", "CPU worker pool closed before task finished", current.task)),
          );
        }
      }

      this.#idleSlots.length = 0;
      await Promise.all(
        this.#slots.map(async (slot) => {
          try {
            await slot.worker.terminate();
          } catch {
            // Worker already exited
          }
        }),
      );
      this.#notifyDrained();
    })();

    return this.#closePromise;
  }

  #spawnWorker(): Worker {
    if (this.#inlineSource !== undefined) {
      return new Worker(this.#inlineSource, { eval: true });
    }
    return new Worker(this.#workerScript!);
  }

  #createSlot(index: number): WorkerSlot {
    const slot: WorkerSlot = {
      index,
      worker: this.#spawnWorker(),
      busy: false,
      current: undefined,
    };
    this.#attachWorkerListeners(slot, slot.worker);
    return slot;
  }

  #attachWorkerListeners(slot: WorkerSlot, worker: Worker): void {
    worker.on("message", (msg: WorkerResponseMsg) => {
      if (slot.worker !== worker) return;
      const current = slot.current;
      if (!current || current.id !== msg.id) return;

      slot.current = undefined;
      slot.busy = false;
      this.#activeCount = Math.max(0, this.#activeCount - 1);

      if (!current.settled) {
        if (msg.ok) {
          this.#settle(current, ok(msg.value));
        } else {
          this.#settle(
            current,
            err(
              cpuError(
                msg.errorCode ?? "TASK_FAILED",
                msg.errorMessage ?? "CPU task failed",
                current.task,
              ),
            ),
          );
        }
      }

      this.#onSlotAvailable(slot);
    });

    const handleCrash = (reason: string): void => {
      if (slot.worker !== worker) return;
      const current = slot.current;
      slot.current = undefined;
      if (slot.busy) {
        slot.busy = false;
        this.#activeCount = Math.max(0, this.#activeCount - 1);
      }
      if (current && !current.settled) {
        this.#settle(current, err(cpuError("WORKER_CRASHED", reason, current.task)));
      }
      if (!this.#closed) {
        this.#replaceWorker(slot);
      } else {
        this.#notifyDrained();
      }
    };

    worker.on("error", (e: Error) => {
      handleCrash(e.message || "Worker thread error");
    });

    worker.on("exit", (code: number) => {
      if (slot.worker !== worker) return;
      if (!this.#closed) {
        handleCrash(`Worker thread exited unexpectedly (code=${code})`);
      }
    });
  }

  #replaceWorker(slot: WorkerSlot): void {
    const oldWorker = slot.worker;
    // Remove slot from idle list if present before respawning
    const idleIdx = this.#idleSlots.indexOf(slot);
    if (idleIdx >= 0) {
      this.#idleSlots.splice(idleIdx, 1);
    }

    const fresh = this.#spawnWorker();
    slot.worker = fresh;
    slot.busy = false;
    slot.current = undefined;
    this.#attachWorkerListeners(slot, fresh);

    void oldWorker.terminate().catch(() => {});
    this.#onSlotAvailable(slot);
  }

  #enqueue(entry: PendingTask): void {
    const node: QueueNode = { entry, next: undefined };
    if (this.#queueTail === undefined) {
      this.#queueHead = node;
      this.#queueTail = node;
    } else {
      this.#queueTail.next = node;
      this.#queueTail = node;
    }
    this.#queuedCount++;
  }

  #dequeue(): PendingTask | undefined {
    while (this.#queueHead !== undefined) {
      const node = this.#queueHead;
      this.#queueHead = node.next;
      if (this.#queueHead === undefined) {
        this.#queueTail = undefined;
      }
      if (!node.entry.settled) {
        this.#queuedCount = Math.max(0, this.#queuedCount - 1);
        return node.entry;
      }
    }
    return undefined;
  }

  #dispatch(slot: WorkerSlot, entry: PendingTask): void {
    slot.busy = true;
    slot.current = entry;
    entry.dispatched = true;
    entry.slotIndex = slot.index;
    this.#activeCount++;

    const req: WorkerRequestMsg = {
      id: entry.id,
      task: entry.task,
      payload: entry.payload,
    };

    try {
      if (entry.transfer && entry.transfer.length > 0) {
        slot.worker.postMessage(req, entry.transfer);
      } else {
        slot.worker.postMessage(req);
      }
    } catch (e: unknown) {
      slot.busy = false;
      slot.current = undefined;
      this.#activeCount = Math.max(0, this.#activeCount - 1);
      this.#settle(
        entry,
        err(
          cpuError(
            "TASK_FAILED",
            `Failed to post payload to CPU worker: ${e instanceof Error ? e.message : String(e)}`,
            entry.task,
          ),
        ),
      );
      this.#onSlotAvailable(slot);
    }
  }

  #handleTimeout(entry: PendingTask, timeoutMs: number): void {
    if (entry.settled) return;

    if (!entry.dispatched) {
      // Timed out while waiting in queue
      this.#queuedCount = Math.max(0, this.#queuedCount - 1);
      this.#settle(
        entry,
        err(cpuError("TIMEOUT", `CPU task '${entry.task}' timed out in queue after ${timeoutMs}ms`, entry.task)),
      );
      return;
    }

    const slot = this.#slots[entry.slotIndex];
    if (slot && slot.current === entry) {
      slot.current = undefined;
      slot.busy = false;
      this.#activeCount = Math.max(0, this.#activeCount - 1);
      this.#settle(
        entry,
        err(cpuError("TIMEOUT", `CPU task '${entry.task}' timed out after ${timeoutMs}ms`, entry.task)),
      );
      if (!this.#closed) {
        // Terminate wedged worker and respawn a clean replacement thread
        this.#replaceWorker(slot);
      } else {
        this.#notifyDrained();
      }
    } else {
      this.#settle(
        entry,
        err(cpuError("TIMEOUT", `CPU task '${entry.task}' timed out after ${timeoutMs}ms`, entry.task)),
      );
    }
  }

  #onSlotAvailable(slot: WorkerSlot): void {
    if (this.#closed) {
      this.#notifyDrained();
      return;
    }
    const next = this.#dequeue();
    if (next !== undefined) {
      this.#dispatch(slot, next);
      return;
    }
    this.#idleSlots.push(slot);
  }

  #settle(entry: PendingTask, result: Result<unknown, CpuPoolError>): void {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.resolve(result);
  }

  #notifyDrained(): void {
    if (this.#activeCount === 0 && this.#drainResolvers.length > 0) {
      const resolvers = this.#drainResolvers;
      this.#drainResolvers = [];
      for (const r of resolvers) r();
    }
  }
}

/**
 * Creates a fixed-size `CpuWorkerPool` for offloading CPU-intensive work off HTTP event loops.
 */
export function createCpuPool<TTasks extends CpuTaskMap>(
  opts: CpuPoolInlineOptions<TTasks>,
): CpuWorkerPool<TTasks>;
export function createCpuPool(opts: CpuPoolScriptOptions): CpuWorkerPool<CpuTaskMap>;
export function createCpuPool<TTasks extends CpuTaskMap>(
  opts: CpuPoolOptions<TTasks>,
): CpuWorkerPool<TTasks> {
  return new CpuWorkerPool(opts);
}
