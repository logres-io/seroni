import type { ApplicationCode, Context, Logger, Permission, Result, ServiceError } from "@seroni/core";
import { err, formatRfc3339, ok, parseRfc3339, parseRfc3339Precise, serviceError } from "@seroni/core";
import {
  Arr,
  Bool,
  Check,
  DateTime,
  Dflt,
  Duration,
  Enum,
  Int,
  Int32,
  Opt,
  Rec,
  Str,
  Text,
  bind,
  operation,
  type BoundOperation,
  type CheckSchema,
  type FormatSchema,
} from "@seroni/openapi";
import {
  MAX_ARCHIVE_PAGE,
  isPartitionRefusal,
  projectTableDetail,
  projectTableSummary,
  type ArchiveRecord,
  type PartitionError,
  type Partitions,
} from "@seroni/partitions";
import type { Static } from "@seroni/schema";
import { adminPermission, adminSection, type AdminSection } from "./section.ts";
import { clampLimit, internal, pageOfSchema, type AdminPage } from "./wire.ts";

const Retention = Rec("AdminPartitionRetention", {
  kind: Enum(["DROP", "ARCHIVE_THEN_DROP", "KEEP"]),
  after: Opt(Duration()),
  store: Opt(Str()),
});
const Key = Rec("AdminPartitionKey", {
  kind: Enum(["ID", "COLUMN"]),
  column: Str(),
  prefix: Opt(Str()),
  type: Opt(Enum(["TIMESTAMPTZ", "DATE"])),
});
const Status = Enum(["OK", "FAILED", "SKIPPED"]);
const LastPass = Rec("AdminPartitionLastPass", {
  endedAt: DateTime(),
  ensure: Status,
  retention: Status,
  archive: Status,
  created: Int32(),
  dropped: Int32(),
  archived: Int32(),
  trigger: Opt(Enum(["LOOP", "MANUAL"])),
  actor: Opt(Str()),
});
const Archived = Rec("AdminPartitionArchived", {
  objects: Int32(),
  rows: Int(),
  bytes: Int(),
  archivedAt: DateTime(),
});
const Partition = Rec("AdminPartition", {
  name: Str(),
  from: DateTime(),
  to: DateTime(),
  position: Enum(["PAST", "CURRENT", "FUTURE"]),
  bytes: Int(),
  rows: Opt(Int()),
  removalDue: Opt(DateTime()),
  archived: Opt(Archived),
});
const Interval = Enum(["DAY", "WEEK", "MONTH", "YEAR"]);
const TableSummary = Rec("AdminPartitionTableSummary", {
  name: Str(),
  database: Opt(Str()),
  key: Key,
  interval: Interval,
  ahead: Int32(),
  retention: Retention,
  healthy: Bool(),
  lastPass: Opt(LastPass),
  partitionCount: Int32(),
  bytes: Int(),
  rows: Opt(Int()),
  partitionsWithoutEstimate: Int32(),
  oldestFrom: Opt(DateTime()),
  nextRemovalDue: Opt(DateTime()),
});
const TableList = Rec("AdminPartitionTableList", { tables: Arr(TableSummary) });
const Table = Rec("AdminPartitionTable", {
  name: Str(),
  database: Opt(Str()),
  key: Key,
  interval: Interval,
  ahead: Int32(),
  retention: Retention,
  healthy: Bool(),
  lastPass: Opt(LastPass),
  partitions: Arr(Partition),
  detached: Arr(Str()),
  strays: Arr(Str()),
  bytes: Int(),
  rows: Opt(Int()),
  partitionsWithoutEstimate: Int32(),
});
const Archive = Rec("AdminPartitionArchive", {
  table: Str(),
  partition: Str(),
  from: Opt(DateTime()),
  to: Opt(DateTime()),
  objects: Int32(),
  rows: Int(),
  bytes: Int(),
  archivedAt: DateTime(),
  key: Str(),
});
export type AdminPartitionArchive = Static<typeof Archive>;
const PassBody = Rec("AdminPartitionPassBody", { table: Opt(Text({ maxLength: 200 })) });
const PassResults = Rec("AdminPartitionPassResults", {
  results: Arr(
    Rec("AdminPartitionPassResult", {
      table: Str(),
      created: Int32(),
      dropped: Int32(),
      archived: Int32(),
      failed: Arr(Enum(["ensure", "retention", "archive"])),
    }),
  ),
});
// Go's time.Time.IsZero: 0001-01-01T00:00:00Z at any offset, with no fraction left after nanoseconds
const ZERO_SECONDS = -62135596800n;
const given = (t: string): boolean => {
  const p = parseRfc3339Precise(t);
  return !p.ok || p.value.epochSeconds !== ZERO_SECONDS || p.value.nanos !== 0;
};
const GivenInstant = (): CheckSchema<FormatSchema> => Check(DateTime(), { code: "NotNull", message: "must be given", valid: given });
const EnsureBody = Rec("AdminPartitionEnsureBody", { from: GivenInstant(), to: GivenInstant() });
const EnsureResult = Rec("AdminPartitionEnsureResult", { created: Int32(), alreadyDue: Int32() });

const NOT_FOUND = { status: 404, code: "PARTITION_TABLE_NOT_FOUND", message: "no declared table has this name" };

const REFUSAL_PREFIX =
  /^partitions: (?:range is invalid|range needs too many partitions|a detached table has the name of a partition): /;

/** The permission that opens the section and reads it. */
export function partitionsView(application: ApplicationCode): Permission {
  return adminPermission(application, "partitions", "view");
}

/** The permission of the two actions: run a pass, ensure a range. */
export function partitionsManage(application: ApplicationCode): Permission {
  return adminPermission(application, "partitions", "manage");
}

/** What the section calls; `Partitions` has it. */
export type PartitionsReads = Pick<Partitions, "status" | "tableStatus" | "archives" | "runPass" | "ensureAs">;

export interface PartitionsAdmin {
  readonly section: AdminSection;
  bind(partitions: PartitionsReads, logger: Logger): readonly BoundOperation[];
}

function archiveOf(r: ArchiveRecord): AdminPartitionArchive {
  return {
    table: r.table,
    partition: r.partition,
    ...(r.from !== null && r.to !== null ? { from: formatRfc3339(r.from), to: formatRfc3339(r.to) } : {}),
    objects: r.objects,
    rows: r.rows,
    bytes: r.bytes,
    archivedAt: formatRfc3339(r.archivedAt),
    key: r.key,
  };
}

/** The `partitions` section, for platform operators only: a partition holds the rows of every client. */
export function partitionsAdmin(application: ApplicationCode): PartitionsAdmin {
  const view = { context: true, permission: partitionsView(application), operatorsOnly: true } as const;
  const manage = { context: true, permission: partitionsManage(application), operatorsOnly: true } as const;
  const tags = ["admin"];
  const list = operation({
    id: "listAdminPartitions",
    method: "GET",
    path: "/api/admin/partitions",
    summary: "The partitioned tables: declaration, health, last pass and totals",
    tags,
    auth: view,
    response: TableList,
  });
  const get = operation({
    id: "getAdminPartitionTable",
    method: "GET",
    path: "/api/admin/partitions/{table}",
    summary: "One partitioned table with its partitions",
    tags,
    auth: view,
    params: { table: Str() },
    response: Table,
    errors: [NOT_FOUND],
  });
  const archives = operation({
    id: "listAdminPartitionArchives",
    method: "GET",
    path: "/api/admin/partitions/{table}/archives",
    summary: "The archived partitions of a table, newest first",
    tags,
    auth: view,
    params: { table: Str() },
    query: { limit: Dflt(Int32(), 50), after: Opt(Str()) },
    response: pageOfSchema(Archive),
    errors: [NOT_FOUND],
  });
  const pass = operation({
    id: "runAdminPartitionPass",
    method: "POST",
    path: "/api/admin/partitions/passes",
    summary: "Run the ensure-then-retention pass now, for one table or all",
    tags,
    auth: manage,
    body: PassBody,
    response: PassResults,
    errors: [
      NOT_FOUND,
      { status: 409, code: "PARTITION_PASS_RUNNING", message: "another pass is running; a manual pass is refused, never queued" },
    ],
  });
  const ensure = operation({
    id: "ensureAdminPartitions",
    method: "POST",
    path: "/api/admin/partitions/{table}/ensure",
    summary: "Create the partitions that cover a range",
    tags,
    auth: manage,
    params: { table: Str() },
    body: EnsureBody,
    response: EnsureResult,
    errors: [
      NOT_FOUND,
      { status: 400, code: "PARTITION_RANGE_INVALID", message: "the range ends before it starts, or starts before 1970" },
      { status: 400, code: "PARTITION_RANGE_TOO_LARGE", message: "the range needs more partitions than one call creates" },
      { status: 409, code: "PARTITION_DETACHED_LEFTOVER", message: "a detached table has the name of a partition in the range" },
    ],
  });

  return {
    section: adminSection({
      id: "partitions",
      title: "Partitions",
      path: "/admin/partitions",
      permission: view.permission,
      icon: "i-lucide-database",
      description: "The partitioned tables: their partitions, retention and archives, for platform operators.",
      operatorsOnly: true,
      operations: [list, get, archives, pass, ensure],
    }),
    bind(p: PartitionsReads, logger: Logger): readonly BoundOperation[] {
      const opts = { logger, module: "admin" };
      const failed = (op: string, table: string, e: PartitionError): Result<never, ServiceError> => {
        if (e.reason === "TABLE_NOT_DECLARED") {
          return err(serviceError(404, "PARTITION_TABLE_NOT_FOUND", `no declared table is named '${table}'`));
        }
        if (e.reason === "PASS_RUNNING") {
          return err(
            serviceError(409, "PARTITION_PASS_RUNNING", "another pass is running; try again when it has ended"),
          );
        }
        if (isPartitionRefusal(e)) return err(serviceError(e.httpStatus, e.code, e.message.replace(REFUSAL_PREFIX, "")));
        return internal(logger, op, e.code, e.message);
      };
      return [
        bind(
          list,
          async () => {
            const all = await p.status();
            return all.ok ? ok({ tables: all.value.map(projectTableSummary) }) : failed(list.id, "", all.error);
          },
          opts,
        ),
        bind(
          get,
          async ({ params }) => {
            const st = await p.tableStatus(params.table);
            if (!st.ok) return failed(get.id, params.table, st.error);
            return st.value === null
              ? err(serviceError(404, "PARTITION_TABLE_NOT_FOUND", `no declared table is named '${params.table}'`))
              : ok(projectTableDetail(st.value));
          },
          opts,
        ),
        bind(
          archives,
          async ({ params, query }): Promise<Result<AdminPage<AdminPartitionArchive>, ServiceError>> => {
            const limit = clampLimit(query.limit);
            const found = await p.archives(params.table, {
              limit: limit + 1,
              ...(query.after !== undefined ? { after: query.after } : {}),
            });
            if (!found.ok) return failed(archives.id, params.table, found.error);
            const records = found.value.slice(0, limit);
            const last = records.at(-1);
            let more = found.value.length > limit;
            // A full page of the module's own maximum cannot carry the extra record that says another follows.
            if (!more && last !== undefined && records.length === limit && limit >= MAX_ARCHIVE_PAGE) {
              const next = await p.archives(params.table, { limit: 1, after: last.partition });
              if (!next.ok) return failed(archives.id, params.table, next.error);
              more = next.value.length > 0;
            }
            const items = records.map(archiveOf);
            return ok(more && last !== undefined ? { items, nextCursor: last.partition } : { items });
          },
          opts,
        ),
        bind(
          pass,
          async ({ ctx, body }) => {
            const table = body.table ?? "";
            const ran = await p.runPass(ctx as Context, table);
            if (!ran.ok) return failed(pass.id, table, ran.error);
            return ok({
              results: ran.value.map((r) => ({
                table: r.table,
                created: r.created,
                dropped: r.dropped,
                archived: r.archived,
                failed: r.failed,
              })),
            });
          },
          opts,
        ),
        bind(
          ensure,
          async ({ ctx, params, body }) => {
            const from = parseRfc3339(body.from);
            const to = parseRfc3339(body.to);
            if (!from.ok || !to.ok) {
              return err(serviceError(400, "PARTITION_RANGE_INVALID", "the range is not two RFC 3339 instants"));
            }
            const res = await p.ensureAs(ctx, params.table, from.value, to.value);
            return res.ok
              ? ok({ created: res.value.created, alreadyDue: res.value.alreadyDue })
              : failed(ensure.id, params.table, res.error);
          },
          opts,
        ),
      ];
    },
  };
}
