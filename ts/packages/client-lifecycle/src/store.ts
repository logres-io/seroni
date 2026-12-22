import {
  ClientId,
  err,
  formatRfc3339,
  formatUtcMicros,
  instantFromMillis,
  ok,
  parseRfc3339,
  type Instant,
  type Result,
} from "@seroni/core";
import type { Db, DbError, SqlRow, SqlValue, Tx } from "@seroni/db";
import { loaded, type Repository } from "@seroni/usecase";
import type { HookCount } from "./hooks.ts";
import { parseClientState, type Client } from "./state.ts";

/** Name of the client registry table. */
export const TABLE_NAME = "fw_clients";
/** Name of the purge proof table. */
export const PURGES_TABLE = "fw_client_purges";

/** Proof of a completed purge stored in `fw_client_purges` (contract §9.5). */
export interface PurgeRecord {
  readonly id: string;
  readonly client: string;
  readonly platformId: string;
  readonly offboardingId: string;
  readonly announcedAt: Instant;
  readonly offboardDate: Instant;
  readonly exportRunId?: string | undefined;
  readonly exportedAt?: Instant | undefined;
  readonly purgeRunId: string;
  readonly purgeStartedAt: Instant;
  readonly keyDestroyedAt?: Instant | undefined;
  readonly purgedAt: Instant;
  readonly noCopyAfter: Instant;
  readonly hooks: readonly HookCount[];
  readonly forcedBy?: string | undefined;
  readonly reportedAt?: Instant | undefined;
}

type SqlQueryable = Pick<Db | Tx, "query" | "execute">;

const CLIENT_COLUMNS = `client_id, platform_id, state, version, platform_entitled,
    platform_status, platform_revision, platform_checked_at, first_seen_at, onboarded_at,
    suspended_at, resumed_at, offboarding_id, offboarding_announced_at, offboard_date, purge_at,
    date_confirmed_by, exported_at, export_run_id, latest_export_run_id, purge_forced_by,
    purge_started_at, key_destroyed_at, purged_at, run_id, run_transition, pending_transition,
    failure_code, failure_at, failures, created_at, updated_at`;

const SELECT_ONE = `SELECT ${CLIENT_COLUMNS} FROM fw_clients WHERE client_id = $1`;
const SELECT_ALL = `SELECT ${CLIENT_COLUMNS} FROM fw_clients ORDER BY client_id`;
const SELECT_ACTIVE = "SELECT client_id FROM fw_clients WHERE state = 'ACTIVE' ORDER BY client_id";

const INSERT_ROW = `INSERT INTO fw_clients (client_id, platform_id, state, version,
    platform_entitled, platform_status, platform_revision, platform_checked_at, first_seen_at,
    onboarded_at, suspended_at, resumed_at, offboarding_id, offboarding_announced_at,
    offboard_date, purge_at, date_confirmed_by, exported_at, export_run_id, latest_export_run_id,
    purge_forced_by, purge_started_at, key_destroyed_at, purged_at, run_id, run_transition,
    pending_transition, failure_code, failure_at, failures, created_at, updated_at)
    VALUES ($1, $2, $3, 1, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9::timestamptz,
    $10::timestamptz, $11::timestamptz, $12, $13::timestamptz, $14::timestamptz, $15::timestamptz,
    $16, $17::timestamptz, $18, $19, $20, $21::timestamptz, $22::timestamptz, $23::timestamptz,
    $24, $25, $26, $27, $28::timestamptz, $29, $30::timestamptz, $31::timestamptz)`;

const UPDATE_ROW = `UPDATE fw_clients SET platform_id = $2, state = $3, version = $32,
    platform_entitled = $4, platform_status = $5, platform_revision = $6,
    platform_checked_at = $7::timestamptz, first_seen_at = $8::timestamptz,
    onboarded_at = $9::timestamptz, suspended_at = $10::timestamptz,
    resumed_at = $11::timestamptz, offboarding_id = $12,
    offboarding_announced_at = $13::timestamptz, offboard_date = $14::timestamptz,
    purge_at = $15::timestamptz, date_confirmed_by = $16, exported_at = $17::timestamptz,
    export_run_id = $18, latest_export_run_id = $19, purge_forced_by = $20,
    purge_started_at = $21::timestamptz, key_destroyed_at = $22::timestamptz,
    purged_at = $23::timestamptz, run_id = $24, run_transition = $25,
    pending_transition = $26, failure_code = $27, failure_at = $28::timestamptz,
    failures = $29, created_at = $30::timestamptz, updated_at = $31::timestamptz
    WHERE client_id = $1 AND version = $33`;

const PROOF_COLUMNS = `id, client_id, platform_id, offboarding_id, announced_at,
    offboard_date, export_run_id, exported_at, purge_run_id, purge_started_at, key_destroyed_at,
    purged_at, no_copy_after, hooks::text AS hooks_text, forced_by, reported_at`;

function optTsParam(v: Instant | undefined): string | null {
  return v !== undefined ? formatUtcMicros(v) : null;
}

function optStrParam(v: string | undefined): string | null {
  return v !== undefined && v.length > 0 ? v : null;
}

function parseDbTimestamp(raw: unknown, col: string): Result<Instant, DbError> {
  if (raw instanceof Date) {
    return ok(instantFromMillis(raw.getTime()));
  }
  if (typeof raw === "string") {
    const normalized = raw.includes("T")
      ? raw
      : raw.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
    const parsed = parseRfc3339(normalized);
    if (parsed.ok) return parsed;
    const fallback = Date.parse(raw);
    if (Number.isFinite(fallback)) {
      return ok(instantFromMillis(fallback));
    }
  }
  return err({ kind: "other", message: `invalid timestamp in column '${col}'` });
}

/**
 * Reads the columns of one row. The first timestamp that does not parse is kept in `problem`, so a
 * row is scanned in one expression and refused as a whole.
 */
class RowReader {
  readonly #row: SqlRow;
  problem: DbError | undefined;

  constructor(row: SqlRow) {
    this.#row = row;
  }

  str(col: string): string {
    return String(this.#row[col] ?? "");
  }

  /** undefined for NULL and for the empty text. */
  opt(col: string): string | undefined {
    return this.str(col) || undefined;
  }

  bool(col: string): boolean {
    return Boolean(this.#row[col]);
  }

  int(col: string): number {
    return Number(this.#row[col] ?? 0);
  }

  at(col: string): Instant {
    const parsed = parseDbTimestamp(this.#row[col], col);
    if (parsed.ok) return parsed.value;
    this.problem ??= parsed.error;
    return instantFromMillis(0);
  }

  optAt(col: string): Instant | undefined {
    return this.#row[col] === null || this.#row[col] === undefined ? undefined : this.at(col);
  }
}

/** Leaves out the fields that are undefined, so that a row has only the fields that are set. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

function parseCode(raw: string): Result<ClientId, DbError> {
  const parsed = ClientId.parse(raw);
  return parsed.ok
    ? parsed
    : err({ kind: "other", message: `invalid client_id '${raw}': ${parsed.error.message}` });
}

export function scanClientRow(
  row: SqlRow,
): Result<{ readonly client: Client; readonly version: number }, DbError> {
  const r = new RowReader(row);
  const code = parseCode(r.str("client_id"));
  if (!code.ok) return code;
  const state = parseClientState(r.str("state"));
  if (!state.ok) return err({ kind: "other", message: state.error });
  const client: Client = compact({
    code: code.value,
    platformId: r.str("platform_id"),
    state: state.value,
    platformEntitled: r.bool("platform_entitled"),
    platformStatus: r.str("platform_status"),
    platformRevision: r.int("platform_revision"),
    platformCheckedAt: r.at("platform_checked_at"),
    firstSeenAt: r.at("first_seen_at"),
    onboardedAt: r.optAt("onboarded_at"),
    suspendedAt: r.optAt("suspended_at"),
    resumedAt: r.optAt("resumed_at"),
    offboardingId: r.opt("offboarding_id"),
    offboardingAnnouncedAt: r.optAt("offboarding_announced_at"),
    offboardDate: r.optAt("offboard_date"),
    purgeAt: r.optAt("purge_at"),
    dateConfirmedBy: r.opt("date_confirmed_by"),
    exportedAt: r.optAt("exported_at"),
    exportRunId: r.opt("export_run_id"),
    latestExportRunId: r.opt("latest_export_run_id"),
    purgeForcedBy: r.opt("purge_forced_by"),
    purgeStartedAt: r.optAt("purge_started_at"),
    keyDestroyedAt: r.optAt("key_destroyed_at"),
    purgedAt: r.optAt("purged_at"),
    runId: r.opt("run_id"),
    runTransition: r.opt("run_transition"),
    pendingTransition: r.opt("pending_transition"),
    failureCode: r.opt("failure_code"),
    failureAt: r.optAt("failure_at"),
    failures: r.int("failures"),
    createdAt: r.at("created_at"),
    updatedAt: r.at("updated_at"),
  });
  return r.problem === undefined ? ok({ client, version: r.int("version") }) : err(r.problem);
}

function clientParams(c: Client): SqlValue[] {
  return [
    c.code,
    c.platformId,
    c.state,
    c.platformEntitled,
    c.platformStatus,
    c.platformRevision,
    formatUtcMicros(c.platformCheckedAt),
    formatUtcMicros(c.firstSeenAt),
    optTsParam(c.onboardedAt),
    optTsParam(c.suspendedAt),
    optTsParam(c.resumedAt),
    optStrParam(c.offboardingId),
    optTsParam(c.offboardingAnnouncedAt),
    optTsParam(c.offboardDate),
    optTsParam(c.purgeAt),
    optStrParam(c.dateConfirmedBy),
    optTsParam(c.exportedAt),
    optStrParam(c.exportRunId),
    optStrParam(c.latestExportRunId),
    optStrParam(c.purgeForcedBy),
    optTsParam(c.purgeStartedAt),
    optTsParam(c.keyDestroyedAt),
    optTsParam(c.purgedAt),
    optStrParam(c.runId),
    optStrParam(c.runTransition),
    optStrParam(c.pendingTransition),
    optStrParam(c.failureCode),
    optTsParam(c.failureAt),
    c.failures,
    formatUtcMicros(c.createdAt),
    formatUtcMicros(c.updatedAt),
  ];
}

export async function readRow(
  exec: SqlQueryable,
  client: ClientId,
): Promise<Result<{ readonly client: Client; readonly version: number } | undefined, DbError>> {
  const res = await exec.query(SELECT_ONE, [client]);
  if (!res.ok) return res;
  const row = res.value.rows[0];
  if (!row) return ok(undefined);
  return scanClientRow(row);
}

export async function readAllRows(exec: SqlQueryable): Promise<Result<readonly Client[], DbError>> {
  const res = await exec.query(SELECT_ALL);
  if (!res.ok) return res;
  const out: Client[] = [];
  for (const row of res.value.rows) {
    const scanned = scanClientRow(row);
    if (!scanned.ok) return scanned;
    out.push(scanned.value.client);
  }
  return ok(out);
}

export async function selectActiveClients(
  exec: SqlQueryable,
): Promise<Result<readonly ClientId[], DbError>> {
  const res = await exec.query(SELECT_ACTIVE);
  if (!res.ok) return res;
  const out: ClientId[] = [];
  for (const row of res.value.rows) {
    const parsed = parseCode(String(row["client_id"]));
    if (!parsed.ok) return parsed;
    out.push(parsed.value);
  }
  return ok(out);
}

export async function countClientRows(exec: SqlQueryable): Promise<Result<number, DbError>> {
  const res = await exec.query("SELECT count(*) AS cnt FROM fw_clients");
  if (!res.ok) return res;
  return ok(Number(res.value.rows[0]?.["cnt"] ?? 0));
}

export async function countOverdueClients(
  exec: SqlQueryable,
  now: Instant,
): Promise<Result<number, DbError>> {
  const res = await exec.query(
    `SELECT count(*) AS cnt FROM fw_clients
     WHERE (state = 'OFFBOARDING' AND purge_at <= $1::timestamptz)
        OR (state = 'PURGING' AND offboard_date <= $1::timestamptz)`,
    [formatUtcMicros(now)],
  );
  if (!res.ok) return res;
  return ok(Number(res.value.rows[0]?.["cnt"] ?? 0));
}

export async function findCodeByPlatformId(
  exec: SqlQueryable,
  platformId: string,
): Promise<Result<ClientId | undefined, DbError>> {
  const res = await exec.query(
    "SELECT client_id FROM fw_clients WHERE platform_id = $1 ORDER BY client_id LIMIT 1",
    [platformId],
  );
  if (!res.ok) return res;
  const row = res.value.rows[0];
  return row ? parseCode(String(row["client_id"])) : ok(undefined);
}

export async function insertClientRow(
  exec: SqlQueryable,
  client: Client,
): Promise<Result<void, DbError>> {
  const res = await exec.execute(INSERT_ROW, clientParams(client));
  if (!res.ok) return res;
  return ok(undefined);
}

export async function updateClientRow(
  exec: SqlQueryable,
  client: Client,
  expectedVersion: number,
): Promise<Result<boolean, DbError>> {
  const params = [...clientParams(client), expectedVersion + 1, expectedVersion];
  const res = await exec.execute(UPDATE_ROW, params);
  if (!res.ok) return res;
  return ok(res.value === 1);
}

/** The client's row as the aggregate of the module's use cases. */
export const clientRepository: Repository<Client, ClientId> = {
  entityType: "Client",
  entityId: (c) => c.code,
  async find(db, client, id) {
    const row = await readRow(db, id);
    if (!row.ok) return row;
    return ok(row.value && loaded(client, row.value.version, row.value.client));
  },
  insert: (tx, _client, c) => insertClientRow(tx, c),
  async update(tx, _client, c, check) {
    const written = await updateClientRow(tx, c, check.expected);
    return written.ok ? ok(written.value ? 1 : 0) : written;
  },
  async delete() {
    return err({ kind: "other", message: "a client's row is never deleted" });
  },
};

/** A {@link HookCount} as JSON: in a run's checkpoint and result, on the proof and in the admin view. */
export interface HookCountJson {
  readonly name: string;
  readonly point: string;
  readonly count: number;
  readonly kept?: number;
  readonly basis?: string;
  readonly until?: string;
  readonly remaining?: number;
}

export function hookCountJson(h: HookCount): HookCountJson {
  return {
    name: h.name,
    point: h.point,
    count: h.count,
    ...(h.kept ? { kept: h.kept } : {}),
    ...(h.basis ? { basis: h.basis } : {}),
    ...(h.until !== undefined ? { until: formatRfc3339(h.until) } : {}),
    ...(h.remaining ? { remaining: h.remaining } : {}),
  };
}

export function parseHookCounts(items: readonly HookCountJson[]): Result<readonly HookCount[], string> {
  const out: HookCount[] = [];
  for (const { until, ...rest } of items) {
    if (until === undefined) {
      out.push(rest);
      continue;
    }
    const at = parseRfc3339(until);
    if (!at.ok) return err(`the until of hook '${rest.name}': ${at.error}`);
    out.push({ ...rest, until: at.value });
  }
  return ok(out);
}

function parseHooksColumn(text: string): Result<readonly HookCount[], DbError> {
  let message = "expected a JSON array of objects";
  try {
    const raw = JSON.parse(text) as unknown;
    if (Array.isArray(raw) && raw.every((h) => h !== null && typeof h === "object")) {
      const parsed = parseHookCounts(raw as HookCountJson[]);
      if (parsed.ok) return parsed;
      message = parsed.error;
    }
  } catch (e: unknown) {
    message = e instanceof Error ? e.message : String(e);
  }
  return err({ kind: "other", message: `decode proof hooks: ${message}` });
}

export async function appendPurgeProof(
  exec: SqlQueryable,
  proof: PurgeRecord,
): Promise<Result<void, DbError>> {
  const hooksJson = JSON.stringify(proof.hooks.map(hookCountJson));
  const purgedTs = formatUtcMicros(proof.purgedAt);
  const res = await exec.execute(
    `INSERT INTO fw_client_purges (id, client_id, platform_id, offboarding_id, announced_at,
     offboard_date, export_run_id, exported_at, purge_run_id, purge_started_at,
     key_destroyed_at, purged_at, no_copy_after, hooks, forced_by, created_at)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7, $8::timestamptz, $9,
     $10::timestamptz, $11::timestamptz, $12::timestamptz, $13::timestamptz, $14::text::jsonb, $15,
     $12::timestamptz)`,
    [
      proof.id,
      proof.client,
      proof.platformId,
      proof.offboardingId,
      formatUtcMicros(proof.announcedAt),
      formatUtcMicros(proof.offboardDate),
      optStrParam(proof.exportRunId),
      optTsParam(proof.exportedAt),
      proof.purgeRunId,
      formatUtcMicros(proof.purgeStartedAt),
      optTsParam(proof.keyDestroyedAt),
      purgedTs,
      formatUtcMicros(proof.noCopyAfter),
      hooksJson,
      optStrParam(proof.forcedBy),
    ],
  );
  if (!res.ok) return res;
  return ok(undefined);
}

function scanProofRow(row: SqlRow): Result<PurgeRecord, DbError> {
  const hooks = parseHooksColumn(String(row["hooks_text"] ?? "[]"));
  if (!hooks.ok) return hooks;
  const r = new RowReader(row);
  const proof: PurgeRecord = compact({
    id: r.str("id"),
    client: r.str("client_id"),
    platformId: r.str("platform_id"),
    offboardingId: r.str("offboarding_id"),
    announcedAt: r.at("announced_at"),
    offboardDate: r.at("offboard_date"),
    exportRunId: r.opt("export_run_id"),
    exportedAt: r.optAt("exported_at"),
    purgeRunId: r.str("purge_run_id"),
    purgeStartedAt: r.at("purge_started_at"),
    keyDestroyedAt: r.optAt("key_destroyed_at"),
    purgedAt: r.at("purged_at"),
    noCopyAfter: r.at("no_copy_after"),
    hooks: hooks.value,
    forcedBy: r.opt("forced_by"),
    reportedAt: r.optAt("reported_at"),
  });
  return r.problem === undefined ? ok(proof) : err(r.problem);
}

export async function readPurgeProof(
  exec: SqlQueryable,
  proofId: string,
): Promise<Result<PurgeRecord | undefined, DbError>> {
  const res = await exec.query(`SELECT ${PROOF_COLUMNS} FROM fw_client_purges WHERE id = $1`, [
    proofId,
  ]);
  if (!res.ok) return res;
  const row = res.value.rows[0];
  if (!row) return ok(undefined);
  return scanProofRow(row);
}

export async function readPurgeProofs(
  exec: SqlQueryable,
  client: ClientId,
): Promise<Result<readonly PurgeRecord[], DbError>> {
  const res = await exec.query(
    `SELECT ${PROOF_COLUMNS} FROM fw_client_purges WHERE client_id = $1 ORDER BY id DESC`,
    [client],
  );
  if (!res.ok) return res;
  const out: PurgeRecord[] = [];
  for (const row of res.value.rows) {
    const scanned = scanProofRow(row);
    if (!scanned.ok) return scanned;
    out.push(scanned.value);
  }
  return ok(out);
}

export async function readUnreportedProofIds(
  exec: SqlQueryable,
): Promise<Result<readonly string[], DbError>> {
  const res = await exec.query(
    "SELECT id FROM fw_client_purges WHERE reported_at IS NULL ORDER BY id LIMIT 100",
  );
  if (!res.ok) return res;
  return ok(res.value.rows.map((r) => String(r["id"] ?? "")));
}

export async function markProofReported(
  exec: SqlQueryable,
  proofId: string,
  reportedAt: Instant,
): Promise<Result<void, DbError>> {
  const res = await exec.execute(
    "UPDATE fw_client_purges SET reported_at = $2::timestamptz WHERE id = $1 AND reported_at IS NULL",
    [proofId, formatUtcMicros(reportedAt)],
  );
  if (!res.ok) return res;
  return ok(undefined);
}
