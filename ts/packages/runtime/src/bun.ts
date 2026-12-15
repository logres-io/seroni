import type { SqlClient, SqlClientOptions } from "@seroni/db";
import type { ServerAdapter } from "@seroni/http";
import { bunServer, bunSqlClient } from "@seroni/runtime-bun";

export const RUNTIME_NAME = "bun" as const;

export function createServerAdapter(): ServerAdapter {
  return bunServer();
}

export function createSqlClient(opts: SqlClientOptions): Promise<SqlClient> {
  return bunSqlClient(opts);
}

export { bunServer, bunSqlClient };
