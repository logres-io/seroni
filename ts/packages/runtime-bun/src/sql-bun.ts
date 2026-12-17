import type { SqlClient, SqlClientOptions } from "@seroni/db";
import { postgresSqlClient } from "@seroni/runtime-node";

/**
 * The PostgreSQL `SqlClient` on Bun.
 *
 * One rule for both runtimes: a column comes back as the same JavaScript value whichever driver
 * reads it. Date and time columns (`timestamptz`, `timestamp`, `date`) are PostgreSQL's own text
 * (`2026-10-13 08:00:03.123456+00`), never a `Date`: a `Date` holds milliseconds and drops the
 * microseconds PostgreSQL keeps. `int8` and `numeric` are strings (a number cannot hold them),
 * `jsonb`/`json` are parsed values, `bytea` is a `Uint8Array`, arrays are arrays of these, `bool` is
 * a boolean and SQL NULL is `null`.
 *
 * `Bun.SQL` cannot give that: it turns every date and time into a `Date` before the application sees
 * it and has no hook to keep the text. So Bun uses the same `postgres.js` client as Node, which does,
 * and the two runtimes cannot differ. (Cost: no native driver on Bun; `Bun.SQL` is the faster one.)
 */
export function bunSqlClient(opts: SqlClientOptions): Promise<SqlClient> {
  return postgresSqlClient(opts);
}
