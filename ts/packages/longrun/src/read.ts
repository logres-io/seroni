import { err, hasPermission, ok, serviceError, type Context, type Result, type ServiceError } from "@seroni/core";
import type { SqlValue } from "@seroni/db";
import { checkDownloadName, listObjects, readUrl } from "@seroni/objectstore";
import { route, type Route } from "@seroni/http";
import { MODULE_ID, RESULT_LINK_EXPIRY_MS, TABLE_NAME } from "./constants.ts";
import type { RunsInner } from "./inner.ts";
import {
  COLUMNS,
  REQUEST_CANCEL,
  RUN_STATES,
  SELECT_ONE,
  isTerminal,
  toRecord,
  type RunRecord,
  type RunState,
} from "./record.ts";
import { topicOf } from "./push.ts";
import { formatMs } from "./util.ts";

/** A run as the routes answer it (contract section 12.1). Never the parameters or the checkpoint. */
export interface RunView {
  readonly id: string;
  readonly kind: string;
  readonly state: RunState;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly updatedAt: string;
  readonly finishedAt?: string;
  readonly cancelRequested: boolean;
  /** Whether the reader may ask for the run to be stopped now. */
  readonly canCancel: boolean;
  readonly steps: number;
  /** Present while a failed step waits to be tried again. */
  readonly stepFailures?: number;
  readonly nextAttemptAt?: string;
  readonly progress: RunProgress;
  readonly result?: unknown;
  readonly resultObject?: RunObject;
  readonly error?: RunError;
  /** The push topic of the run's changes; absent when none is written for it. */
  readonly topic?: string;
}

export interface RunProgress {
  readonly done: number;
  /** 0 when the whole is unknown. */
  readonly total: number;
  readonly detail?: unknown;
}

/** The large result as a reader sees it: never its store or its key. */
export interface RunObject {
  readonly contentType?: string;
  readonly fileName?: string;
  readonly bytes: number;
  readonly href?: string;
}

export interface RunError {
  readonly code: string;
  readonly message: string;
}

export interface RunPage {
  readonly items: readonly RunView[];
  /** The `after` of the next page; absent on the last. */
  readonly nextCursor?: string;
}

export interface ListOptions {
  readonly kind?: string;
  readonly state?: RunState;
  /** Every run of the client, for a holder of the read-all permission (403 otherwise). */
  readonly all?: boolean;
  /** 1 to 100; default 20. */
  readonly limit?: number;
  /** The id the page before ended with. */
  readonly after?: string;
}

const forbidden = (message: string): ServiceError =>
  serviceError(403, "FORBIDDEN", message, {}, { kind: "AUTHORIZATION" });
const notFound = (message: string): ServiceError =>
  serviceError(404, "NOT_FOUND", message, {}, { kind: "NOT_FOUND" });
const invalid = (message: string): ServiceError =>
  serviceError(400, "VALIDATION", message, {}, { kind: "VALIDATION" });
const noSuchRun = (): ServiceError => notFound("There is no such run.");

function internal(r: RunsInner, what: string, cause: { readonly message: string }): ServiceError {
  r.logger.error("long run: a read failed", { what, error: cause.message });
  return serviceError(500, "INTERNAL", "Something went wrong.", {}, { kind: "INTERNAL", logged: true });
}

function startedBy(ctx: Context, rec: RunRecord): boolean {
  return ctx.principal !== undefined && rec.principal !== undefined && ctx.principal.id === rec.principal;
}

/** The read rule (contract section 12.2): the starter, or a holder of the read-all permission. */
export function mayRead(r: RunsInner, ctx: Context, rec: RunRecord): boolean {
  return startedBy(ctx, rec) || (r.readAll !== undefined && hasPermission(ctx, r.readAll));
}

/** The cancel rule: the starter, or a holder of the cancel-all permission. */
export function mayCancel(r: RunsInner, ctx: Context, rec: RunRecord): boolean {
  return startedBy(ctx, rec) || (r.cancelAll !== undefined && hasPermission(ctx, r.cancelAll));
}

export function runPath(r: RunsInner, id: string): string {
  return `${r.base}/long-runs/${id}`;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null; // not possible for a jsonb column's text
  }
}

export function buildView(r: RunsInner, ctx: Context, rec: RunRecord): RunView {
  const topic = topicOf(r, rec.principal, rec.id);
  const retrying = rec.state === "RUNNING" && rec.nextAttemptAt !== undefined;
  let resultObject: RunObject | undefined;
  if (rec.state === "SUCCEEDED" && rec.objStore !== undefined && rec.objKey !== undefined) {
    resultObject = {
      ...(rec.objType !== undefined ? { contentType: rec.objType } : {}),
      ...(rec.objName !== undefined ? { fileName: rec.objName } : {}),
      bytes: rec.objBytes ?? 0,
      ...(r.stores !== undefined ? { href: `${runPath(r, rec.id)}/result` } : {}),
    };
  }
  return {
    id: rec.id,
    kind: rec.kind,
    state: rec.state,
    createdAt: formatMs(rec.createdAt),
    ...(rec.startedAt !== undefined ? { startedAt: formatMs(rec.startedAt) } : {}),
    updatedAt: formatMs(rec.updatedAt),
    ...(rec.finishedAt !== undefined ? { finishedAt: formatMs(rec.finishedAt) } : {}),
    cancelRequested: rec.cancelAt !== undefined,
    canCancel: !isTerminal(rec.state) && rec.cancelAt === undefined && mayCancel(r, ctx, rec),
    steps: rec.steps,
    ...(retrying ? { stepFailures: rec.stepFailures, nextAttemptAt: formatMs(rec.nextAttemptAt!) } : {}),
    progress: {
      done: rec.done,
      total: rec.total,
      ...(rec.detail !== undefined ? { detail: parseJson(rec.detail) } : {}),
    },
    ...(rec.state === "SUCCEEDED" && rec.result !== undefined ? { result: parseJson(rec.result) } : {}),
    ...(resultObject !== undefined ? { resultObject } : {}),
    ...(rec.state === "FAILED"
      ? { error: { code: rec.errCode ?? "", message: rec.errMessage ?? "" } }
      : {}),
    ...(topic !== undefined ? { topic } : {}),
  };
}

async function find(
  r: RunsInner,
  id: string,
  client: string,
): Promise<Result<RunRecord | undefined, ServiceError>> {
  const res = await r.db.query(SELECT_ONE, [id, client]);
  if (!res.ok) return err(internal(r, "select", res.error));
  const row = res.value.rows[0];
  return ok(row === undefined ? undefined : toRecord(row));
}

/** Reads a run of `ctx`'s client that `ctx` may read; 404 for any other, as for none. */
async function readable(r: RunsInner, ctx: Context, id: string): Promise<Result<RunRecord, ServiceError>> {
  const found = await find(r, id, ctx.client);
  if (!found.ok) return found;
  const rec = found.value;
  if (rec === undefined || !mayRead(r, ctx, rec)) return err(noSuchRun());
  return ok(rec);
}

/** The run's view for `ctx`: one it started, or any of the client's for a holder of the read-all permission; 404 otherwise. */
export async function viewRun(r: RunsInner, ctx: Context, id: string): Promise<Result<RunView, ServiceError>> {
  const rec = await readable(r, ctx, id);
  if (!rec.ok) return rec;
  return ok(buildView(r, ctx, rec.value));
}

/** A run as it is stored, for the application's own code; applies the client and no other rule. */
export async function readRun(
  r: RunsInner,
  ctx: Context,
  id: string,
): Promise<Result<RunRecord | undefined, ServiceError>> {
  return find(r, id, ctx.client);
}

/** The `202` answer of a request that has just started `id`, with `Location` set. */
export async function acceptedRun(r: RunsInner, ctx: Context, id: string): Promise<Result<Response, ServiceError>> {
  const found = await find(r, id, ctx.client);
  if (!found.ok) return found;
  if (found.value === undefined) return err(noSuchRun());
  return ok(
    new Response(JSON.stringify(buildView(r, ctx, found.value)), {
      status: 202,
      headers: { "Content-Type": "application/json", Location: runPath(r, id) },
    }),
  );
}

export async function cancelRun(r: RunsInner, ctx: Context, id: string): Promise<Result<RunView, ServiceError>> {
  const readRes = await readable(r, ctx, id);
  if (!readRes.ok) return readRes;
  const rec = readRes.value;
  if (!mayCancel(r, ctx, rec)) return err(forbidden("You may not cancel this run."));
  const marked = await r.db.execute(REQUEST_CANCEL, [
    rec.id,
    rec.client,
    formatMs(r.clock.now()),
    ctx.principal?.id ?? null,
  ]);
  if (!marked.ok) return err(internal(r, "cancel", marked.error));
  if (marked.value === 1) {
    r.logger.info("long run: cancel requested", { run: rec.id, kind: rec.kind }, ctx);
  }
  const again = await find(r, id, ctx.client);
  if (!again.ok) return again;
  if (again.value === undefined) return err(noSuchRun());
  return ok(buildView(r, ctx, again.value));
}

export async function listRuns(
  r: RunsInner,
  ctx: Context,
  o: ListOptions,
): Promise<Result<RunPage, ServiceError>> {
  const args: SqlValue[] = [ctx.client];
  const conds = ["client_id = $1"];
  const arg = (v: SqlValue): string => {
    args.push(v);
    return `$${args.length}`;
  };
  if (o.all === true) {
    if (r.readAll === undefined || !hasPermission(ctx, r.readAll)) {
      return err(forbidden("You may not list the runs of others."));
    }
  } else {
    if (ctx.principal === undefined) return ok({ items: [] });
    conds.push(`principal_id = ${arg(ctx.principal.id)}`);
  }
  if (o.kind !== undefined && o.kind !== "") conds.push(`kind = ${arg(o.kind)}`);
  if (o.state !== undefined) conds.push(`state = ${arg(o.state)}`);
  if (o.after !== undefined && o.after !== "") conds.push(`id < ${arg(o.after)}`);
  const requested = o.limit === undefined || o.limit === 0 ? 20 : o.limit;
  const size = Math.min(Math.max(requested, 1), 100);
  const limit = arg(size + 1);
  const res = await r.db.query(
    `SELECT ${COLUMNS} FROM ${TABLE_NAME} WHERE ${conds.join(" AND ")} ORDER BY id DESC LIMIT ${limit}::integer`,
    args,
  );
  if (!res.ok) return err(internal(r, "list", res.error));
  const items: RunView[] = [];
  let nextCursor: string | undefined;
  for (const row of res.value.rows) {
    const rec = toRecord(row);
    if (items.length === size) {
      nextCursor = items[size - 1]?.id;
      break;
    }
    items.push(buildView(r, ctx, rec));
  }
  return ok({ items, ...(nextCursor !== undefined ? { nextCursor } : {}) });
}

const RESULT_GONE = "The result of this run is no longer kept.";

const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

async function resultRoute(r: RunsInner, req: Request, ctx: Context, id: string): Promise<Result<Response, ServiceError>> {
  const readRes = await readable(r, ctx, id);
  if (!readRes.ok) return readRes;
  const rec = readRes.value;
  if (rec.state !== "SUCCEEDED" || rec.objStore === undefined || rec.objKey === undefined) {
    return err(notFound("This run has no result to download."));
  }
  const stores = r.stores;
  const store = stores?.get(rec.objStore);
  if (store === undefined) {
    r.logger.error("long run: the result is in a store this application does not have", { run: rec.id, store: rec.objStore }, ctx);
    return err(serviceError(500, "INTERNAL", "Something went wrong.", {}, { kind: "INTERNAL", logged: true }));
  }
  const key = rec.objKey;
  if (r.signResults) {
    const page = await listObjects(store, { prefix: key, limit: 1 });
    if (page.ok) {
      if (page.value.entries[0]?.key !== key) return err(notFound(RESULT_GONE));
      let name = rec.objName ?? "";
      if (!FILE_NAME_RE.test(name) || !checkDownloadName(name).ok) name = "result";
      const signed = await readUrl(store, key, { expiresMs: RESULT_LINK_EXPIRY_MS, downloadAs: name });
      if (signed.ok) {
        return ok(
          new Response(null, {
            status: 303,
            headers: {
              Location: signed.value.url,
              "Cache-Control": "private, no-store",
              "Referrer-Policy": "no-referrer",
            },
          }),
        );
      }
      if (signed.error.kind !== "unsupported") return err(internal(r, "sign", signed.error));
    } else if (page.error.kind !== "unsupported") {
      return err(internal(r, "list", page.error));
    }
  }
  const got = await store.getObject(key);
  if (!got.ok) return err(internal(r, "get", got.error));
  if (got.value === undefined) return err(notFound(RESULT_GONE));
  const contentType = rec.objType ?? (got.value.contentType.length > 0 ? got.value.contentType : "application/octet-stream");
  let disposition = "attachment";
  if (rec.objName !== undefined && FILE_NAME_RE.test(rec.objName)) {
    disposition += `; filename="${rec.objName}"`;
  }
  void req;
  return ok(
    new Response(got.value.content as never, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Disposition": disposition,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    }),
  );
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/**
 * The read, list and cancel routes, and the result route when the module has object stores. They
 * require a Context (a signed-in caller) and name no permission of their own: the starter's right
 * comes from having started the run.
 */
export function buildRoutes(r: RunsInner): readonly Route[] {
  const base = `${r.base}/long-runs`;
  const routes: Route[] = [
    route({
      method: "GET",
      path: `${base}/{id}`,
      module: MODULE_ID,
      auth: { context: true },
      handler: async (_req, c) => {
        const view = await viewRun(r, c.ctx, c.params["id"] ?? "");
        return view.ok ? ok(jsonResponse(200, view.value)) : view;
      },
    }),
    route({
      method: "GET",
      path: base,
      module: MODULE_ID,
      auth: { context: true },
      handler: async (req, c) => {
        const q = new URL(req.url).searchParams;
        const limitText = q.get("limit");
        let limit = 20;
        if (limitText !== null) {
          limit = /^\d+$/.test(limitText) ? Number(limitText) : 0;
          if (limit < 1 || limit > 100) return err(invalid("limit must be 1 to 100"));
        }
        const allText = q.get("all");
        if (allText !== null && allText !== "true" && allText !== "false") {
          return err(invalid("all must be true or false"));
        }
        const stateText = q.get("state");
        if (stateText !== null && !RUN_STATES.includes(stateText as RunState)) {
          return err(invalid(`state must be one of ${RUN_STATES.join(", ")}`));
        }
        const kind = q.get("kind");
        const after = q.get("after");
        const page = await listRuns(r, c.ctx, {
          all: allText === "true",
          limit,
          ...(kind !== null ? { kind } : {}),
          ...(stateText !== null ? { state: stateText as RunState } : {}),
          ...(after !== null ? { after } : {}),
        });
        return page.ok ? ok(jsonResponse(200, page.value)) : page;
      },
    }),
    route({
      method: "POST",
      path: `${base}/{id}/cancel`,
      module: MODULE_ID,
      auth: { context: true },
      handler: async (_req, c) => {
        const view = await cancelRun(r, c.ctx, c.params["id"] ?? "");
        return view.ok ? ok(jsonResponse(200, view.value)) : view;
      },
    }),
  ];
  if (r.stores !== undefined) {
    routes.push(
      route({
        method: "GET",
        path: `${base}/{id}/result`,
        module: MODULE_ID,
        auth: { context: true },
        handler: (req, c) => resultRoute(r, req, c.ctx, c.params["id"] ?? ""),
      }),
    );
  }
  return routes;
}
