import type { Result, StartupError } from "@seroni/core";
import type { SqlClient, SqlClientOptions } from "@seroni/db";
import type { ServerAdapter } from "@seroni/http";
import { nodeServer, postgresSqlClient, uwsServer } from "@seroni/runtime-node";
import {
  serveClusterWithAdapter,
  type ClusterHandle,
  type ServeClusterOptions,
} from "./cluster.ts";

export const RUNTIME_NAME = "node" as const;

/**
 * `uWebSockets.js`, without which the application does not start; `preferNodeHttp` chooses `node:http` instead.
 * A program compiled by Perry is always served by `node:http`.
 */
export function createServerAdapter(opts?: { readonly preferNodeHttp?: boolean }): ServerAdapter {
  return opts?.preferNodeHttp ? nodeServer() : uwsServer();
}

export function createSqlClient(opts: SqlClientOptions): Promise<SqlClient> {
  return postgresSqlClient(opts);
}

export function serveCluster(
  options: ServeClusterOptions,
): Promise<Result<ClusterHandle, StartupError>> {
  return serveClusterWithAdapter(createServerAdapter, options);
}

export { uwsServer, nodeServer, postgresSqlClient };

export {
  ENV_HTTP_WORKERS,
  ENV_WORKER_COUNT,
  ENV_WORKER_ID,
  ENV_WORKER_ROLE,
  detectAvailableCores,
  getClusterWorkerInfo,
  parseCgroupCpuMax,
  parseWorkerSpec,
  resolveWorkerCount,
  resolveWorkerCountFromEnv,
  shouldRunBackgroundWorker,
  splitPoolSize,
  type BackgroundWorkerPolicy,
  type ClusterWorkerInfo,
  type CpuDetectionOptions,
  type WorkerRole,
  type WorkerSpec,
} from "./topology.ts";

export {
  buildBunSpawnCommand,
  isBunStandaloneBinary,
  runCluster,
  type ClusterBackgroundContext,
  type ClusterBackgroundIsolation,
  type ClusterExit,
  type ClusterHandle,
  type ClusterWorkerContext,
  type ClusterWorkerHandle,
  type RunClusterOptions,
  type ServeClusterApp,
  type ServeClusterOptions,
} from "./cluster.ts";

export {
  ISOLATED_READY_TYPE,
  ISOLATED_SHUTDOWN_TYPE,
  BackgroundWorker,
  runIsolatedWorker,
  runIsolatedWorkerEntry,
  type BackgroundWorkerInlineContext,
  type BackgroundWorkerOptions,
  type IsolatedProcessWorkerOptions,
  type IsolatedThreadWorkerOptions,
  type IsolatedWorkerExit,
  type IsolatedWorkerHandle,
  type IsolatedWorkerMode,
  type IsolatedWorkerOptions,
  type IsolatedWorkerRuntime,
} from "./isolated-worker.ts";

export {
  CpuWorkerPool,
  cpuTransfer,
  createCpuPool,
  defineCpuWorkerTasks,
  type CpuPoolError,
  type CpuPoolErrorCode,
  type CpuPoolInlineOptions,
  type CpuPoolOptions,
  type CpuPoolOptionsBase,
  type CpuPoolScriptOptions,
  type CpuPoolStats,
  type CpuRunOptions,
  type CpuTaskContext,
  type CpuTaskHandler,
  type CpuTaskMap,
  type CpuTransferResult,
} from "./cpu-pool.ts";
