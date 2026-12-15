import type { SqlClient, SqlClientOptions } from "@seroni/db";
import type { ServerAdapter } from "@seroni/http";
import { nodeServer, postgresSqlClient, uwsServer } from "@seroni/runtime-node";

export const RUNTIME_NAME = "node" as const;

export function createServerAdapter(opts?: { readonly preferNodeHttp?: boolean }): ServerAdapter {
  return opts?.preferNodeHttp ? nodeServer() : uwsServer();
}

export function createSqlClient(opts: SqlClientOptions): Promise<SqlClient> {
  return postgresSqlClient(opts);
}

export { uwsServer, nodeServer, postgresSqlClient };
