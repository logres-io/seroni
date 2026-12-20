import { ClientId, err, formatRfc3339, instantFromMillis, ok, type Result } from "@seroni/core";
import {
  createKysely,
  defineQueries,
  execKysely,
  sqlQuery,
  type Db,
  type DbError,
  type SqlRow,
  type Tx,
} from "@seroni/db";
import { loaded, type Loaded, type Repository } from "@seroni/usecase";
import { SAMPLE_ITEM_STATUSES, SampleItemId, SampleItemTitle, type SampleItem, type SampleItemStatus } from "./domain.ts";

const corrupt = (column: string): DbError => ({ kind: "other", message: `corrupt sample_items.${column}` });

/** A row as a stored aggregate; a value the domain would refuse is a corrupt row, never a sample item. */
function parseRow(row: SqlRow): Result<Loaded<SampleItem>, DbError> {
  const id = SampleItemId.parse(row["id"]);
  if (!id.ok) return err(corrupt("id"));
  const client = ClientId.parse(row["client_id"]);
  if (!client.ok) return err(corrupt("client_id"));
  const title = SampleItemTitle.parse(row["title"]);
  if (!title.ok) return err(corrupt("title"));
  const status = SAMPLE_ITEM_STATUSES.find((s) => s === row["status"]);
  if (status === undefined) return err(corrupt("status"));
  // BIGINT columns arrive as text or as a number, and times as text or a Date, as the driver likes:
  // every query selects times as milliseconds
  const version = Number(row["version"]);
  if (!Number.isSafeInteger(version) || version < 1) return err(corrupt("version"));
  return ok(
    loaded(client.value, version, {
      id: id.value,
      title: title.value,
      status,
      flagged: row["flagged"] === true,
      createdAt: instantFromMillis(Math.round(Number(row["created_ms"]))),
      updatedAt: instantFromMillis(Math.round(Number(row["updated_ms"]))),
    }),
  );
}

const COLUMNS = `id, client_id, version, title, status, flagged,
       (extract(epoch from created_at) * 1000)::bigint AS created_ms,
       (extract(epoch from updated_at) * 1000)::bigint AS updated_ms`;

interface SampleItemParams {
  readonly id: SampleItemId;
  readonly clientId: ClientId;
  readonly title: SampleItemTitle;
  readonly status: SampleItemStatus;
  readonly flagged: boolean;
  readonly updatedAt: string;
}

/** The columns `list` builds on, for Kysely. */
interface SampleItemsDatabase {
  readonly sample_items: {
    readonly id: string;
    readonly client_id: string;
    readonly version: string;
    readonly title: string;
    readonly status: string;
    readonly flagged: boolean;
    readonly created_at: string;
    readonly updated_at: string;
  };
}

/** The client's sample items counted by status, and how many of each are flagged. */
export interface SampleItemCounts {
  readonly open: number;
  readonly closed: number;
  readonly openFlagged: number;
  readonly closedFlagged: number;
}

/** The static queries and every write. test/sql.test.ts prepares each one against the migrated schema. */
export const sampleItemQueries = defineQueries({
  find: sqlQuery.optional<{ readonly id: SampleItemId; readonly clientId: ClientId }, Loaded<SampleItem>>(
    `SELECT ${COLUMNS} FROM sample_items WHERE id = :id AND client_id = :clientId`,
    parseRow,
  ),
  countByStatus: sqlQuery.one<{ readonly clientId: ClientId }, SampleItemCounts>(
    `SELECT count(*) FILTER (WHERE status = 'OPEN') AS open,
            count(*) FILTER (WHERE status = 'CLOSED') AS closed,
            count(*) FILTER (WHERE status = 'OPEN' AND flagged) AS open_flagged,
            count(*) FILTER (WHERE status = 'CLOSED' AND flagged) AS closed_flagged
       FROM sample_items
      WHERE client_id = :clientId`,
    (row) => ({
      open: Number(row["open"]),
      closed: Number(row["closed"]),
      openFlagged: Number(row["open_flagged"]),
      closedFlagged: Number(row["closed_flagged"]),
    }),
  ),
  insert: sqlQuery.exec<SampleItemParams & { readonly version: number; readonly createdAt: string }>(
    `INSERT INTO sample_items (id, client_id, version, title, status, flagged, created_at, updated_at)
     VALUES (:id, :clientId, :version, :title, :status, :flagged, :createdAt::timestamptz, :updatedAt::timestamptz)`,
  ),
  update: sqlQuery.execRows<SampleItemParams & { readonly expected: number; readonly next: number }>(
    `UPDATE sample_items
        SET version = :next, title = :title, status = :status, flagged = :flagged, updated_at = :updatedAt::timestamptz
      WHERE id = :id AND client_id = :clientId AND version = :expected`,
  ),
  delete: sqlQuery.execRows<{ readonly id: SampleItemId; readonly clientId: ClientId; readonly expected: number }>(
    `DELETE FROM sample_items WHERE id = :id AND client_id = :clientId AND version = :expected`,
  ),
});

const params = (client: ClientId, of: SampleItem): SampleItemParams => ({
  id: of.id,
  clientId: client,
  title: of.title,
  status: of.status,
  flagged: of.flagged,
  updatedAt: formatRfc3339(of.updatedAt),
});

export interface SampleItemFilter {
  readonly status?: SampleItemStatus;
  /** The id the previous page ended at. */
  readonly after?: string;
  readonly limit: number;
}

/**
 * A page of the client's sample items, newest first (ids grow with time). Its filters are optional, so Kysely builds the
 * statement; no check reads it, so test/service.test.ts runs every combination of the filters.
 */
async function list(
  db: Db | Tx,
  client: ClientId,
  filter: SampleItemFilter,
): Promise<Result<readonly Loaded<SampleItem>[], DbError>> {
  let query = createKysely<SampleItemsDatabase>(db)
    .selectFrom("sample_items")
    .select(["id", "client_id", "version", "title", "status", "flagged"])
    .select(({ eb, fn, val }) => [
      eb(fn<number>("date_part", [val("epoch"), "created_at"]), "*", 1000).as("created_ms"),
      eb(fn<number>("date_part", [val("epoch"), "updated_at"]), "*", 1000).as("updated_ms"),
    ])
    .where("client_id", "=", client)
    .orderBy("id", "desc")
    .limit(filter.limit);
  if (filter.status !== undefined) query = query.where("status", "=", filter.status);
  if (filter.after !== undefined) query = query.where("id", "<", filter.after);

  const rows = await execKysely(() => query.execute());
  if (!rows.ok) return rows;
  const page: Loaded<SampleItem>[] = [];
  for (const row of rows.value) {
    const parsed = parseRow(row);
    if (!parsed.ok) return parsed;
    page.push(parsed.value);
  }
  return ok(page);
}

/** The repository the use cases save through, and the reads of the JSON operations. */
export interface SampleItemRepository extends Repository<SampleItem, SampleItemId> {
  find(db: Db | Tx, client: ClientId, id: SampleItemId): Promise<Result<Loaded<SampleItem> | undefined, DbError>>;
  list(db: Db | Tx, client: ClientId, filter: SampleItemFilter): Promise<Result<readonly Loaded<SampleItem>[], DbError>>;
}

export const sampleItemRepository: SampleItemRepository = {
  entityType: "SampleItem",
  find: (db, client, id) => sampleItemQueries.find(db, { id, clientId: client }),
  list,
  insert: (tx, client, of) =>
    sampleItemQueries.insert(tx, { ...params(client, of), version: 1, createdAt: formatRfc3339(of.createdAt) }),
  // Zero rows updated is a stale version: the runner answers STALE_AGGREGATE.
  update: (tx, client, of, check) => sampleItemQueries.update(tx, { ...params(client, of), ...check }),
  delete: (tx, client, of, check) =>
    sampleItemQueries.delete(tx, { id: of.id, clientId: client, expected: check.expected }),
};
