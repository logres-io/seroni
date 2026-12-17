import {
  activeSpan,
  scrubSql,
  sqlQueryName,
  startChildSpan,
  type ActiveSpan,
  type Clock,
  type CounterFamily,
  type GaugeFamily,
  type Metrics,
  type Result,
  type SpanControl,
  type TimerFamily,
} from "@seroni/core";
import {
  extractSqlOperationName,
  type DbError,
  type PoolStats,
  type StatementTracer,
} from "./sql-client.ts";

/** What a database handle does for each statement: time it, make its span, report it (tracing contract sections 6.4 and 10). */
export interface DbInstrumentation {
  readonly database: string;
  readonly clock: Clock;
  readonly tracer?: StatementTracer;
  /** Read live: `buildTracing` sets `databaseStatements` from `tracing.database`. */
  readonly spans?: SpanControl;
  readonly durations?: TimerFamily;
  readonly failures?: CounterFamily;
  /** `fw_db_pool_connections{database,state}`, read from the pool when a statement starts and ends. */
  readonly pool?: { readonly connections: GaugeFamily; stats(): PoolStats };
  /** The span's `db.namespace` and `server.address`: from the URL, never its credentials. */
  readonly namespace?: string;
  readonly serverAddress?: string;
}

export const DB_POOL_CONNECTIONS_METRIC = "fw_db_pool_connections";

/** Where a connection URL points; undefined fields when it cannot be read. Never the user or password. */
export function connectionTarget(url: string): { readonly namespace?: string; readonly serverAddress?: string } {
  try {
    const u = new URL(url.trim().replace(/^jdbc:/, ""));
    const db = decodeURIComponent(u.pathname.replace(/^\//, ""));
    return {
      ...(db !== "" ? { namespace: db } : {}),
      ...(u.hostname !== "" ? { serverAddress: u.hostname } : {}),
    };
  } catch {
    return {};
  }
}

export function dbPoolGauge(metrics: Metrics): GaugeFamily {
  return metrics.gauge(
    DB_POOL_CONNECTIONS_METRIC,
    "Connections of the pool by state: idle, in_use, max.",
    "database",
    "state",
  );
}

export const DB_POOL_WAIT_METRIC = "fw_db_pool_wait_duration_seconds";

/** The `onPoolWait` of an instance's client: it times every wait, a failed one included. */
export function dbPoolWait(metrics: Metrics, clock: Clock, database: string): () => () => void {
  const waits = metrics
    .timer(DB_POOL_WAIT_METRIC, "Time a caller waited for a connection from the pool.", ["database"])
    .labels(database);
  return () => {
    const start = clock.monotonicMs();
    return () => waits.recordMs(clock.monotonicMs() - start);
  };
}

function observePool(obs: DbInstrumentation): void {
  if (obs.pool === undefined) return;
  const s = obs.pool.stats();
  obs.pool.connections.labels(obs.database, "idle").set(s.idle);
  obs.pool.connections.labels(obs.database, "in_use").set(s.active);
  obs.pool.connections.labels(obs.database, "max").set(s.max);
}

export const DB_QUERY_DURATION_METRIC = "fw_db_query_duration_seconds";
export const DB_QUERY_ERRORS_METRIC = "fw_db_query_errors_total";

/** Registers the two statement metrics (idempotent per registry); a statement is timed whether or not it is traced. */
export function dbStatementMetrics(metrics: Metrics): {
  readonly durations: TimerFamily;
  readonly failures: CounterFamily;
} {
  return {
    durations: metrics.timer(
      DB_QUERY_DURATION_METRIC,
      "Time a statement took, by instance and query: a generated query's name, or the statement's first keyword.",
      ["database", "query"],
    ),
    failures: metrics.counter(
      DB_QUERY_ERRORS_METRIC,
      "Statements that failed for a reason other than a retryable conflict or a constraint.",
      "database",
      "query",
    ),
  };
}

const SQLSTATE_RE = /^[0-9A-Z]{5}$/;

function sqlStateOf(e: DbError): string | undefined {
  if (e.kind === "connection") return undefined;
  return SQLSTATE_RE.test(e.sqlState ?? "") ? e.sqlState : undefined;
}

/**
 * A conflict the runner retries (class 40) and a constraint (class 23) are outcomes, not errors
 * (tracing contract section 6.3); everything else that failed is.
 */
export function isStatementFailure(e: DbError): boolean {
  switch (e.kind) {
    case "unique-violation":
    case "serialization":
    case "deadlock":
      return false;
    case "connection":
      return true;
    case "other": {
      const state = sqlStateOf(e);
      return !(state !== undefined && (state.startsWith("40") || state.startsWith("23")));
    }
  }
}

function inactive(obs: DbInstrumentation): boolean {
  return (
    obs.tracer === undefined &&
    obs.durations === undefined &&
    obs.failures === undefined &&
    obs.pool === undefined &&
    activeSpan() === undefined
  );
}

/**
 * Runs one statement wrapped: the span starts before it (so it has the right start), the timing and
 * the error count follow it. The statement's text is scrubbed of literals and the bound values are
 * never given to anything here; the span's message is the SQLSTATE or a fixed phrase, never the
 * driver's own text, which repeats values. `report` is false for BEGIN, COMMIT and ROLLBACK, which
 * the `StatementTracer` has never seen.
 */
export async function observeStatement<T>(
  obs: DbInstrumentation,
  sql: string,
  report: boolean,
  run: () => Promise<Result<T, DbError>>,
): Promise<Result<T, DbError>> {
  if (inactive(obs)) return run();

  const name = sqlQueryName(sql);
  let span: ActiveSpan | undefined;
  if (obs.spans?.databaseStatements !== false) {
    span = startChildSpan("CLIENT", `db ${name}`);
    if (span !== undefined && span.isRecording()) {
      span.setAttributes({
        "db.system.name": "postgresql",
        "fw.db.instance": obs.database,
        "db.query.text": scrubSql(sql),
        ...(obs.namespace !== undefined ? { "db.namespace": obs.namespace } : {}),
        ...(obs.serverAddress !== undefined ? { "server.address": obs.serverAddress } : {}),
      });
    }
  }
  observePool(obs);
  const t0 = obs.clock.monotonicMs();
  let res: Result<T, DbError>;
  try {
    res = await run();
  } catch (thrown: unknown) {
    span?.markFailed("statement failed", "Error");
    span?.end();
    throw thrown;
  }
  const durationMs = obs.clock.monotonicMs() - t0;
  observePool(obs);
  obs.durations?.labels(obs.database, name).recordMs(durationMs);
  if (!res.ok) {
    const failed = isStatementFailure(res.error);
    if (failed) obs.failures?.labels(obs.database, name).inc();
    if (span !== undefined) {
      const state = sqlStateOf(res.error);
      if (state !== undefined) span.setAttributes({ "db.response.status_code": state });
      if (failed) {
        span.markFailed(state !== undefined ? `SQLSTATE ${state}` : "statement failed", `DbError.${res.error.kind}`);
      }
    }
  }
  span?.end();
  if (report && obs.tracer !== undefined) {
    obs.tracer({
      database: obs.database,
      sql,
      operation: extractSqlOperationName(sql),
      durationMs,
      ok: res.ok,
      ...(res.ok ? {} : { errorKind: res.error.kind }),
    });
  }
  return res;
}
