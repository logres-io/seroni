import fs from "node:fs";
import os from "node:os";

export const ENV_HTTP_WORKERS = "HTTP_WORKERS";
export const ENV_WORKER_ID = "SERONI_HTTP_WORKER_ID";
export const ENV_WORKER_COUNT = "SERONI_HTTP_WORKER_COUNT";
export const ENV_WORKER_ROLE = "SERONI_WORKER_ROLE";

export type WorkerSpec = "auto" | number;
export type WorkerRole = "single" | "primary" | "http" | "background";

export interface CpuDetectionOptions {
  readonly platform?: NodeJS.Platform;
  readonly availableParallelism?: () => number;
  readonly readFileSync?: (path: string, encoding: "utf8") => string;
}

const CGROUP_V2_CPU_MAX = "/sys/fs/cgroup/cpu.max";
const CGROUP_V1_QUOTA = "/sys/fs/cgroup/cpu/cpu.cfs_quota_us";
const CGROUP_V1_PERIOD = "/sys/fs/cgroup/cpu/cpu.cfs_period_us";

/**
 * Parses Linux cgroup v2 `/sys/fs/cgroup/cpu.max` content (`"<quota> <period>"`).
 * Returns `undefined` when unlimited (`"max <period>"`) or malformed.
 */
export function parseCgroupCpuMax(content: string): number | undefined {
  const parts = content.trim().split(/\s+/);
  if (parts.length < 2) return undefined;
  const rawQuota = parts[0];
  const rawPeriod = parts[1];
  if (!rawQuota || !rawPeriod || rawQuota === "max") return undefined;
  const quota = Number(rawQuota);
  const period = Number(rawPeriod);
  if (!Number.isFinite(quota) || !Number.isFinite(period) || quota <= 0 || period <= 0) {
    return undefined;
  }
  return Math.max(1, Math.ceil(quota / period));
}

function readCgroupLimit(
  readFile: (path: string, encoding: "utf8") => string,
): number | undefined {
  try {
    const content = readFile(CGROUP_V2_CPU_MAX, "utf8");
    return parseCgroupCpuMax(content);
  } catch {
    // Fall through to cgroup v1 check
  }

  try {
    const quota = Number(readFile(CGROUP_V1_QUOTA, "utf8").trim());
    const period = Number(readFile(CGROUP_V1_PERIOD, "utf8").trim());
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      return Math.max(1, Math.ceil(quota / period));
    }
  } catch {
    // Not in a cgroup-limited container
  }

  return undefined;
}

/**
 * Detects available CPU cores in a container-aware manner.
 * Uses `os.availableParallelism()`, and on Linux also checks `/sys/fs/cgroup/cpu.max`
 * (with cgroup v1 fallback) taking `Math.min(parallelism, Math.ceil(quota / period))`.
 * Always returns an integer `>= 1`.
 */
export function detectAvailableCores(opts?: CpuDetectionOptions): number {
  const platform = opts?.platform ?? process.platform;
  const getParallelism = opts?.availableParallelism ?? os.availableParallelism;
  const rawParallelism = getParallelism();
  const parallelism =
    Number.isFinite(rawParallelism) && rawParallelism >= 1 ? Math.floor(rawParallelism) : 1;

  if (platform === "linux") {
    const readFile =
      opts?.readFileSync ?? ((path: string, encoding: "utf8") => fs.readFileSync(path, encoding));
    const cgroupLimit = readCgroupLimit(readFile);
    if (cgroupLimit !== undefined) {
      return Math.max(1, Math.min(parallelism, cgroupLimit));
    }
  }

  return parallelism;
}

/**
 * Parses an environment variable or raw value (`"auto"` or positive integer) into a `WorkerSpec`.
 */
export function parseWorkerSpec(
  raw: string | number | undefined,
  fallback: WorkerSpec = 1,
): WorkerSpec {
  if (raw === undefined) return fallback;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 1) return fallback;
    return Math.floor(raw);
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return fallback;
  if (trimmed === "auto") return "auto";
  if (!/^\d+$/.test(trimmed)) return fallback;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
}

/**
 * Resolves a worker count specification (`"auto"` or positive integer) with optional upper bound.
 * Always returns an integer `>= 1`.
 */
export function resolveWorkerCount(
  spec?: WorkerSpec,
  maxWorkers?: number,
  detectCores: () => number = detectAvailableCores,
): number {
  let count: number;
  if (spec === "auto") {
    count = detectCores();
  } else if (typeof spec === "number") {
    count = Number.isFinite(spec) ? Math.floor(spec) : 1;
  } else {
    count = 1;
  }

  if (maxWorkers !== undefined && Number.isFinite(maxWorkers) && maxWorkers >= 1) {
    count = Math.min(count, Math.floor(maxWorkers));
  }

  return Math.max(1, count);
}

/**
 * Explicit helper to resolve `HTTP_WORKERS` from environment variables.
 */
export function resolveWorkerCountFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallback: WorkerSpec = 1,
  maxWorkers?: number,
): number {
  const spec = parseWorkerSpec(env[ENV_HTTP_WORKERS], fallback);
  return resolveWorkerCount(spec, maxWorkers);
}

/**
 * Splits a total database connection pool budget across `workers` processes.
 * Returns `totalPoolMax` when `workers <= 1`, else `Math.max(2, Math.floor(totalPoolMax / workers))`.
 */
export function splitPoolSize(totalPoolMax: number, workers: number): number {
  if (!Number.isFinite(workers) || workers <= 1) {
    return totalPoolMax;
  }
  return Math.max(2, Math.floor(totalPoolMax / Math.floor(workers)));
}

export interface ClusterWorkerInfo {
  /** 1..N for HTTP workers (1 in single-process mode), 0 for a dedicated background worker. */
  readonly workerId: number;
  /** Total HTTP worker count (`>= 1`). */
  readonly workerCount: number;
  /** True when running as part of a multi-worker HTTP cluster (`workerCount > 1`). */
  readonly isClustered: boolean;
  /** Active role of this process. */
  readonly role: WorkerRole;
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw.trim())) return undefined;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isSafeInteger(n) && n >= 1 ? n : undefined;
}

/**
 * Reads Seroni cluster worker metadata from environment variables.
 */
export function getClusterWorkerInfo(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ClusterWorkerInfo {
  const rawRole = env[ENV_WORKER_ROLE];
  const parsedCount = parsePositiveInt(env[ENV_WORKER_COUNT]) ?? 1;
  const parsedId = parsePositiveInt(env[ENV_WORKER_ID]);

  if (rawRole === "background") {
    return {
      workerId: 0,
      workerCount: parsedCount,
      isClustered: parsedCount > 1,
      role: "background",
    };
  }

  if (parsedId !== undefined) {
    const workerCount = Math.max(parsedCount, parsedId);
    return {
      workerId: parsedId,
      workerCount,
      isClustered: workerCount > 1,
      role: "http",
    };
  }

  return {
    workerId: 1,
    workerCount: 1,
    isClustered: false,
    role: "single",
  };
}

export type BackgroundWorkerPolicy = "single" | "dedicated" | "all";

/**
 * Returns whether the current process should run background / outbox loops
 * under the given cluster policy:
 * - `"single"` (default): runs once (dedicated background worker, single-process mode, or HTTP worker #1).
 * - `"dedicated"`: runs only in a dedicated background process or single-process mode (never inside HTTP workers).
 * - `"all"`: runs in every process (explicit opt-in for multi-poller setups).
 */
export function shouldRunBackgroundWorker(
  policy: BackgroundWorkerPolicy = "single",
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (policy === "all") return true;
  const info = getClusterWorkerInfo(env);
  if (policy === "dedicated") {
    return info.role === "background" || !info.isClustered;
  }
  return info.role === "background" || !info.isClustered || info.workerId === 1;
}
