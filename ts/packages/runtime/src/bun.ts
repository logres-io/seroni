import type { SqlClient, SqlClientOptions } from "@tarva/db";
import type { ServerAdapter } from "@tarva/http";
import { bunServer, bunSqlClient } from "@tarva/runtime-bun";

export const RUNTIME_NAME = "bun" as const;

export function createServerAdapter(): ServerAdapter {
  return bunServer();
}

export function createSqlClient(opts: SqlClientOptions): Promise<SqlClient> {
  return bunSqlClient(opts);
}

export { bunServer, bunSqlClient };
