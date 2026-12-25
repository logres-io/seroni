import {
  ClientId,
  err,
  formatRfc3339,
  ok,
  permission,
  serviceError,
  type Context,
  type Permission,
  type Result,
  type ServiceError,
} from "@seroni/core";
import { decodeJsonBody, isJsonContentType, json, problem, readBody, route, type Route } from "@seroni/http";
import { Rec, Text } from "@seroni/openapi";
import type { UseCaseError } from "@seroni/usecase";
import {
  clientGateMiddleware,
  forClient,
} from "./gate.ts";
import { MODULE_ID } from "./migrations.ts";
import type { ClientRegistry } from "./registry.ts";
import type { ExportFileDownload, LifecycleError } from "./settings.ts";
import type { Client, ClientState } from "./state.ts";
import { hookCountJson, type HookCountJson, type PurgeRecord } from "./store.ts";

/** Admin section id for client lifecycle (`clients`, contract §13). */
export const SECTION_ID = "clients";
export const ADMIN_BASE_PATH = "/api/admin/clients";
const PURGE = "/purge-without-export";
const CONFIRM_DATE = "/confirm-date";

/** Returns the admin view permission: `{application}:admin:clients:view`. */
export function viewPermission(application: string): Permission {
  return permission(`${application}:admin:clients:view`);
}

/** Returns the admin manage permission (operators-only): `{application}:admin:clients:manage`. */
export function managePermission(application: string): Permission {
  return permission(`${application}:admin:clients:manage`);
}

/** Admin JSON view of a single `fw_clients` row (camelCase wire format). */
export interface ClientView {
  readonly client: string;
  readonly platformId?: string;
  readonly state: ClientState;
  readonly platformEntitled: boolean;
  readonly platformStatus?: string;
  readonly platformRevision: number;
  readonly platformCheckedAt: string;
  readonly firstSeenAt: string;
  readonly onboardedAt?: string;
  readonly suspendedAt?: string;
  readonly resumedAt?: string;
  readonly offboardingId?: string;
  readonly offboardingAnnouncedAt?: string;
  readonly offboardDate?: string;
  readonly purgeAt?: string;
  readonly dateConfirmedBy?: string;
  readonly exportedAt?: string;
  readonly exportRunId?: string;
  readonly latestExportRunId?: string;
  readonly purgeForcedBy?: string;
  readonly purgeStartedAt?: string;
  readonly keyDestroyedAt?: string;
  readonly purgedAt?: string;
  readonly runId?: string;
  readonly runTransition?: string;
  readonly pendingTransition?: string;
  readonly failureCode?: string;
  readonly failureAt?: string;
  readonly failures: number;
  readonly updatedAt: string;
}

export function clientViewOf(c: Client): ClientView {
  return {
    client: c.code,
    ...(c.platformId.length > 0 ? { platformId: c.platformId } : {}),
    state: c.state,
    platformEntitled: c.platformEntitled,
    ...(c.platformStatus.length > 0 ? { platformStatus: c.platformStatus } : {}),
    platformRevision: c.platformRevision,
    platformCheckedAt: formatRfc3339(c.platformCheckedAt),
    firstSeenAt: formatRfc3339(c.firstSeenAt),
    ...(c.onboardedAt !== undefined ? { onboardedAt: formatRfc3339(c.onboardedAt) } : {}),
    ...(c.suspendedAt !== undefined ? { suspendedAt: formatRfc3339(c.suspendedAt) } : {}),
    ...(c.resumedAt !== undefined ? { resumedAt: formatRfc3339(c.resumedAt) } : {}),
    ...(c.offboardingId !== undefined ? { offboardingId: c.offboardingId } : {}),
    ...(c.offboardingAnnouncedAt !== undefined
      ? { offboardingAnnouncedAt: formatRfc3339(c.offboardingAnnouncedAt) }
      : {}),
    ...(c.offboardDate !== undefined ? { offboardDate: formatRfc3339(c.offboardDate) } : {}),
    ...(c.purgeAt !== undefined ? { purgeAt: formatRfc3339(c.purgeAt) } : {}),
    ...(c.dateConfirmedBy !== undefined ? { dateConfirmedBy: c.dateConfirmedBy } : {}),
    ...(c.exportedAt !== undefined ? { exportedAt: formatRfc3339(c.exportedAt) } : {}),
    ...(c.exportRunId !== undefined ? { exportRunId: c.exportRunId } : {}),
    ...(c.latestExportRunId !== undefined ? { latestExportRunId: c.latestExportRunId } : {}),
    ...(c.purgeForcedBy !== undefined ? { purgeForcedBy: c.purgeForcedBy } : {}),
    ...(c.purgeStartedAt !== undefined
      ? { purgeStartedAt: formatRfc3339(c.purgeStartedAt) }
      : {}),
    ...(c.keyDestroyedAt !== undefined
      ? { keyDestroyedAt: formatRfc3339(c.keyDestroyedAt) }
      : {}),
    ...(c.purgedAt !== undefined ? { purgedAt: formatRfc3339(c.purgedAt) } : {}),
    ...(c.runId !== undefined ? { runId: c.runId } : {}),
    ...(c.runTransition !== undefined ? { runTransition: c.runTransition } : {}),
    ...(c.pendingTransition !== undefined ? { pendingTransition: c.pendingTransition } : {}),
    ...(c.failureCode !== undefined ? { failureCode: c.failureCode } : {}),
    ...(c.failureAt !== undefined ? { failureAt: formatRfc3339(c.failureAt) } : {}),
    failures: c.failures,
    updatedAt: formatRfc3339(c.updatedAt),
  };
}

export interface PurgeRecordView {
  readonly id: string;
  readonly client: string;
  readonly platformId: string;
  readonly offboardingId: string;
  readonly announcedAt: string;
  readonly offboardDate: string;
  readonly exportRunId?: string;
  readonly exportedAt?: string;
  readonly purgeRunId: string;
  readonly purgeStartedAt: string;
  readonly keyDestroyedAt?: string;
  readonly purgedAt: string;
  readonly noCopyAfter: string;
  readonly hooks: readonly HookCountJson[];
  readonly forcedBy?: string;
  readonly reportedAt?: string;
}

export function purgeRecordViewOf(p: PurgeRecord): PurgeRecordView {
  return {
    id: p.id,
    client: p.client,
    platformId: p.platformId,
    offboardingId: p.offboardingId,
    announcedAt: formatRfc3339(p.announcedAt),
    offboardDate: formatRfc3339(p.offboardDate),
    ...(p.exportRunId !== undefined ? { exportRunId: p.exportRunId } : {}),
    ...(p.exportedAt !== undefined ? { exportedAt: formatRfc3339(p.exportedAt) } : {}),
    purgeRunId: p.purgeRunId,
    purgeStartedAt: formatRfc3339(p.purgeStartedAt),
    ...(p.keyDestroyedAt !== undefined
      ? { keyDestroyedAt: formatRfc3339(p.keyDestroyedAt) }
      : {}),
    purgedAt: formatRfc3339(p.purgedAt),
    noCopyAfter: formatRfc3339(p.noCopyAfter),
    hooks: p.hooks.map(hookCountJson),
    ...(p.forcedBy !== undefined ? { forcedBy: p.forcedBy } : {}),
    ...(p.reportedAt !== undefined ? { reportedAt: formatRfc3339(p.reportedAt) } : {}),
  };
}

export interface ClientList {
  readonly items: readonly ClientView[];
}

export interface ClientDetail {
  readonly client: ClientView;
  readonly proofs: readonly PurgeRecordView[];
}

function useCaseErrorToResponse(e: UseCaseError): Response {
  return problem(serviceError(e.httpStatus, e.code, e.message, e.details));
}

function lifecycleErrorToResponse(e: LifecycleError): Response {
  if (e.kind === "use-case") {
    return useCaseErrorToResponse(e.error);
  }
  return problem(serviceError(500, "INTERNAL", "internal error"));
}

function downloadToResponse(dl: ExportFileDownload): Response {
  if (dl.kind === "redirect") {
    return new Response(null, {
      status: 302,
      headers: {
        Location: dl.location,
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  }
  const bytes = new Uint8Array(dl.content);
  return new Response(bytes, {
    status: 200,
    headers: {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "Content-Type": dl.contentType,
      "Content-Disposition": `attachment; filename="${dl.fileName}"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

const noSuchClient = (): Response =>
  problem(serviceError(404, "NOT_FOUND", "There is no such client."));

const confirmationMismatch = (): Response =>
  problem(serviceError(422, "CONFIRMATION_MISMATCH", "Type the client's code to confirm."));

const operatorsOnly = (message = "this is for platform operators only"): Response =>
  problem(serviceError(403, "FORBIDDEN", message));

/** `@seroni/admin`'s typed body of the two acts that ask for the client's code (Go's ConfirmDateBody and PurgeWithoutExportBody: MaxLength(100)). */
const ConfirmBody = Rec("AdminClientConfirmBody", { confirm: Text({ maxLength: 100 }) });

/** The `confirm` of the body `{"confirm":"<client code>"}`, read as the typed operation reads it. */
async function readConfirm(req: Request, limit: number): Promise<Result<string, ServiceError>> {
  if (!isJsonContentType(req.headers.get("Content-Type"))) {
    return err(serviceError(415, "UNSUPPORTED_MEDIA_TYPE", "content type must be application/json"));
  }
  const bytes = await readBody(req, limit);
  if (!bytes.ok) return bytes;
  const body = decodeJsonBody(ConfirmBody, bytes.value);
  return body.ok ? ok((body.value as { readonly confirm: string }).confirm) : body;
}

/** Starts an export of `ctx`'s client: `202` with the run and its `Location`. */
async function startExport(registry: ClientRegistry, ctx: Context): Promise<Response> {
  const started = await registry.startExport(ctx);
  if (!started.ok) return lifecycleErrorToResponse(started.error);
  const accepted = await registry.longRuns.accepted(ctx, started.value);
  return accepted.ok ? accepted.value : problem(accepted.error);
}

async function readExport(registry: ClientRegistry, ctx: Context): Promise<Response> {
  const found = await registry.latestExport(ctx);
  if (!found.ok) return lifecycleErrorToResponse(found.error);
  return found.value
    ? json(200, found.value)
    : problem(serviceError(404, "NOT_FOUND", "There is no export."));
}

async function readExportFile(
  registry: ClientRegistry,
  ctx: Context,
  params: Readonly<Record<string, string>>,
): Promise<Response> {
  const file = await registry.readExportFile(ctx, params["hook"] ?? "", params["name"] ?? "");
  return file.ok ? downloadToResponse(file.value) : useCaseErrorToResponse(file.error);
}

/**
 * Returns the client-facing export routes (contract §9.2), all marked open to held clients
 * (`SUSPENDED` / `OFFBOARDING`):
 * - `POST {basePath}/client-export` -> `202 RunView`
 * - `GET  {basePath}/client-export` -> `200 ExportView`
 * - `GET  {basePath}/client-export/files/{hook}/{name}` -> `302` signed URL redirect (or `200` bytes)
 *
 * Returns an empty array when `exportPermission` was not configured on `registry`.
 */
export function exportRoutes(registry: ClientRegistry): readonly Route[] {
  const permission = registry.exportPermission;
  if (!permission) return [];
  const path = `${registry.basePath}/client-export`;
  const shared = {
    module: MODULE_ID,
    auth: { context: true, permission },
    middleware: [clientGateMiddleware(registry)],
    openToHeldClients: true,
  } as const;
  return [
    route({ ...shared, method: "POST", path, handler: (_req, c) => startExport(registry, c.ctx) }),
    route({ ...shared, method: "GET", path, handler: (_req, c) => readExport(registry, c.ctx) }),
    route({
      ...shared,
      method: "GET",
      path: `${path}/files/{hook}/{name}`,
      handler: (_req, c) => readExportFile(registry, c.ctx, c.params),
    }),
  ];
}

/**
 * Returns the operators-only admin routes under `/api/admin/clients` (contract §13).
 */
export function adminRoutes(
  registry: ClientRegistry,
  application = registry.applicationCode,
): readonly Route[] {
  const view = viewPermission(application);
  const manage = managePermission(application);

  const operatorRoute = (
    method: "GET" | "POST",
    path: string,
    perm: Permission,
    handler: (ctx: Context, req: Request) => Promise<Response>,
  ): Route =>
    route({
      method,
      path: `${ADMIN_BASE_PATH}${path}`,
      module: MODULE_ID,
      auth: { context: true, permission: perm },
      handler: async (req, c) =>
        registry.isOperator(c.ctx) ? handler(c.ctx, req) : operatorsOnly(),
    });
  /** An operator's route about the client in its path; the handler's Context is for that client. */
  const clientRoute = (
    method: "GET" | "POST",
    path: string,
    perm: Permission,
    handler: (
      ctx: Context,
      client: ClientId,
      confirm: string,
      params: Readonly<Record<string, string>>,
    ) => Promise<Response>,
  ): Route =>
    route({
      method,
      path: `${ADMIN_BASE_PATH}/{client}${path}`,
      module: MODULE_ID,
      auth: { context: true, permission: perm },
      handler: async (req, c) => {
        if (!registry.isOperator(c.ctx)) {
          return operatorsOnly();
        }
        // a typed operation's order (Go's): the body is read before the client is looked up
        const confirm = path === PURGE || path === CONFIRM_DATE ? await readConfirm(req, c.maxBodyBytes) : ok("");
        if (!confirm.ok) return problem(confirm.error);
        const client = ClientId.parse(c.params["client"] ?? "");
        if (!client.ok || ClientId.isPlatform(client.value)) return noSuchClient();
        return handler(forClient(c.ctx, client.value), client.value, confirm.value, c.params);
      },
    });

  const loadView = async (client: ClientId): Promise<ClientView | Response> => {
    registry.forget(client);
    const row = await registry.state(client);
    if (!row.ok) return lifecycleErrorToResponse(row.error);
    return row.value ? clientViewOf(row.value) : noSuchClient();
  };
  /** Answers an operator's action with the client's row after it. */
  const acted = async (client: ClientId, res: Result<void, LifecycleError>): Promise<Response> => {
    if (!res.ok) return lifecycleErrorToResponse(res.error);
    const after = await loadView(client);
    return after instanceof Response ? after : json(200, after);
  };

  return [
    operatorRoute("GET", "", view, async () => {
      const rows = await registry.listClients();
      if (!rows.ok) return lifecycleErrorToResponse(rows.error);
      const body: ClientList = { items: rows.value.map(clientViewOf) };
      return json(200, body);
    }),
    operatorRoute("POST", "/reconcile", manage, async () => {
      const res = await registry.reconcile();
      return res.ok ? json(200, res.value) : lifecycleErrorToResponse(res.error);
    }),
    clientRoute("GET", "", view, async (_ctx, client) => {
      const row = await loadView(client);
      if (row instanceof Response) return row;
      const proofs = await registry.proofs(client);
      if (!proofs.ok) return lifecycleErrorToResponse(proofs.error);
      const detail: ClientDetail = { client: row, proofs: proofs.value.map(purgeRecordViewOf) };
      return json(200, detail);
    }),
    clientRoute("POST", "/retry", manage, async (ctx, client) =>
      acted(client, await registry.retryTransition(ctx, client)),
    ),
    clientRoute("POST", CONFIRM_DATE, manage, async (ctx, client, confirm) =>
      confirm === client
        ? acted(client, await registry.confirmPurgeDate(ctx, client))
        : confirmationMismatch(),
    ),
    clientRoute("POST", "/export", manage, (ctx) => startExport(registry, ctx)),
    clientRoute("GET", "/export", manage, (ctx) => readExport(registry, ctx)),
    clientRoute("GET", "/export/files/{hook}/{name}", manage, (ctx, _client, _confirm, params) =>
      readExportFile(registry, ctx, params),
    ),
    clientRoute("POST", PURGE, manage, async (ctx, client, confirm) =>
      confirm === client
        ? acted(client, await registry.purgeWithoutExport(ctx, client))
        : confirmationMismatch(),
    ),
  ];
}
