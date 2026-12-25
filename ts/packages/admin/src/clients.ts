import type { ApplicationCode, Context, Logger, Permission, Result, ServiceError } from "@seroni/core";
import { ClientId, err, hasPermission, ok, serviceError } from "@seroni/core";
import {
  clientViewOf,
  forClient,
  managePermission,
  purgeRecordViewOf,
  viewPermission,
  type ClientRegistry,
  type ClientView,
  type ExportFileDownload,
  type LifecycleError,
} from "@seroni/client-lifecycle";
import { problem, route, type Route } from "@seroni/http";
import {
  Arr,
  Bool,
  DateTime,
  Enum,
  Int,
  Int32,
  Json,
  Opt,
  Rec,
  Str,
  Text,
  bind,
  isPlatformOperator,
  operation,
  reply,
  type BoundOperation,
} from "@seroni/openapi";
import { adminSection, type AdminSection } from "./section.ts";
import { internal } from "./wire.ts";

const Client = Rec("AdminClient", {
  client: Str(),
  platformId: Opt(Str()),
  state: Enum(["ONBOARDING", "ACTIVE", "SUSPENDED", "OFFBOARDING", "PURGING", "PURGED"]),
  platformEntitled: Bool(),
  platformStatus: Opt(Str()),
  platformRevision: Int(),
  platformCheckedAt: Opt(DateTime()),
  firstSeenAt: DateTime(),
  onboardedAt: Opt(DateTime()),
  suspendedAt: Opt(DateTime()),
  resumedAt: Opt(DateTime()),
  offboardingId: Opt(Str()),
  offboardingAnnouncedAt: Opt(DateTime()),
  offboardDate: Opt(DateTime()),
  purgeAt: Opt(DateTime()),
  dateConfirmedBy: Opt(Str()),
  exportedAt: Opt(DateTime()),
  exportRunId: Opt(Str()),
  latestExportRunId: Opt(Str()),
  purgeForcedBy: Opt(Str()),
  purgeStartedAt: Opt(DateTime()),
  keyDestroyedAt: Opt(DateTime()),
  purgedAt: Opt(DateTime()),
  runId: Opt(Str()),
  runTransition: Opt(Str()),
  pendingTransition: Opt(Str()),
  failureCode: Opt(Str()),
  failureAt: Opt(DateTime()),
  failures: Int(),
  updatedAt: DateTime(),
});
const ClientList = Rec("AdminClientList", { items: Arr(Client) });
const HookCount = Rec("AdminClientHookCount", {
  name: Str(),
  point: Str(),
  count: Int(),
  kept: Opt(Int()),
  basis: Opt(Str()),
  until: Opt(DateTime()),
  remaining: Opt(Int()),
});
const PurgeRecord = Rec("AdminClientPurgeRecord", {
  id: Str(),
  client: Str(),
  platformId: Str(),
  offboardingId: Str(),
  announcedAt: DateTime(),
  offboardDate: DateTime(),
  exportRunId: Opt(Str()),
  exportedAt: Opt(DateTime()),
  purgeRunId: Str(),
  purgeStartedAt: DateTime(),
  keyDestroyedAt: Opt(DateTime()),
  purgedAt: DateTime(),
  noCopyAfter: DateTime(),
  hooks: Arr(HookCount),
  forcedBy: Opt(Str()),
  reportedAt: Opt(DateTime()),
});
const ClientDetail = Rec("AdminClientDetail", { client: Client, proofs: Arr(PurgeRecord) });
const Reconciled = Rec("AdminClientsReconciled", {
  listed: Int(),
  differences: Int(),
  failures: Int(),
  purges: Int(),
  reports: Int(),
});
const Run = Rec("RunView", {
  id: Str(),
  kind: Str(),
  state: Enum(["QUEUED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED"]),
  createdAt: DateTime(),
  startedAt: Opt(DateTime()),
  updatedAt: DateTime(),
  finishedAt: Opt(DateTime()),
  cancelRequested: Bool(),
  canCancel: Bool(),
  steps: Int32(),
  stepFailures: Opt(Int32()),
  nextAttemptAt: Opt(DateTime()),
  progress: Rec("RunProgress", { done: Int(), total: Int(), detail: Opt(Json()) }),
  result: Opt(Json()),
  resultObject: Opt(
    Rec("RunObject", { contentType: Opt(Str()), fileName: Opt(Str()), bytes: Int(), href: Opt(Str()) }),
  ),
  error: Opt(Rec("RunError", { code: Str(), message: Str() })),
  topic: Opt(Str()),
});
const ExportView = Rec("ExportView", {
  run: Run,
  files: Arr(
    Rec("ExportFile", {
      hook: Str(),
      name: Str(),
      key: Str(),
      contentType: Opt(Str()),
      bytes: Int(),
      sha256: Str(),
    }),
  ),
});
const ConfirmDateBody = Rec("AdminClientConfirmDateBody", { confirm: Text({ maxLength: 100 }) });
const PurgeBody = Rec("AdminClientPurgeWithoutExportBody", { confirm: Text({ maxLength: 100 }) });

const BASE = "/api/admin/clients";
const NOT_FOUND = { status: 404, code: "CLIENT_NOT_FOUND", message: "the registry has no such client" };

/** The permission that shows the section. */
export function clientsView(application: ApplicationCode): Permission {
  return viewPermission(application);
}
/** The permission of every act on a client, and of reading its export. */
export function clientsManage(application: ApplicationCode): Permission {
  return managePermission(application);
}

/** What the section calls; `ClientRegistry` has it. */
export type ClientsAdminPort = Pick<
  ClientRegistry,
  | "listClients"
  | "state"
  | "forget"
  | "proofs"
  | "retryTransition"
  | "confirmPurgeDate"
  | "reconcile"
  | "startExport"
  | "latestExport"
  | "readExportFile"
  | "purgeWithoutExport"
  | "longRuns"
>;

export interface ClientsAdmin {
  readonly section: AdminSection;
  bind(registry: ClientsAdminPort, logger: Logger): readonly BoundOperation[];
  /** The download of an export's files: plain routes, because a file is not a typed operation. */
  fileRoutes(registry: ClientsAdminPort, logger: Logger): readonly Route[];
}

// As Go answers it. The document says CLIENT_NOT_FOUND, which only the use cases answer.
const noSuchClient = serviceError(404, "NOT_FOUND", "There is no such client.");

function clientOf(raw: string): Result<ClientId, ServiceError> {
  const c = ClientId.parse(raw);
  return c.ok && !ClientId.isPlatform(c.value) ? ok(c.value) : err(noSuchClient);
}

const FILE_HEADERS = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };

function download(d: ExportFileDownload): Response {
  if (d.kind === "redirect") {
    return new Response(null, { status: 302, headers: { ...FILE_HEADERS, Location: d.location } });
  }
  return new Response(new Uint8Array(d.content), {
    headers: {
      ...FILE_HEADERS,
      "Content-Type": d.contentType,
      "Content-Disposition": `attachment; filename="${d.fileName}"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * The `clients` section of the client lifecycle (tenant lifecycle contract section 13), for platform
 * operators only. It replaces `adminRoutes` of `@seroni/client-lifecycle`: serve one of the two.
 */
export function clientsAdmin(application: ApplicationCode): ClientsAdmin {
  const view = { context: true, permission: clientsView(application), operatorsOnly: true } as const;
  const manage = { context: true, permission: clientsManage(application), operatorsOnly: true } as const;
  const tags = ["admin"];
  const params = { client: Str() };

  const list = operation({
    id: "listAdminClients",
    method: "GET",
    path: BASE,
    summary: "List the clients the application serves and their states",
    tags,
    auth: view,
    response: ClientList,
  });
  const get = operation({
    id: "getAdminClient",
    method: "GET",
    path: `${BASE}/{client}`,
    summary: "Read one client's row and the proofs of its purges",
    tags,
    auth: view,
    params,
    response: ClientDetail,
    errors: [NOT_FOUND],
  });
  const retry = operation({
    id: "retryAdminClientTransition",
    method: "POST",
    path: `${BASE}/{client}/retry`,
    summary: "Start a failed transition of a client again",
    tags,
    auth: manage,
    params,
    response: Client,
    errors: [
      NOT_FOUND,
      { status: 409, code: "NOTHING_TO_RESTART", message: "no failed transition waits for an operator" },
    ],
  });
  const confirmDate = operation({
    id: "confirmAdminClientPurgeDate",
    method: "POST",
    path: `${BASE}/{client}/confirm-date`,
    summary: "Confirm an offboarding date nearer than the minimum wait",
    tags,
    auth: manage,
    params,
    body: ConfirmDateBody,
    response: Client,
    errors: [
      NOT_FOUND,
      { status: 422, code: "CONFIRMATION_MISMATCH", message: "the confirmation is not the client's code" },
      { status: 409, code: "NOTHING_TO_CONFIRM", message: "no offboarding date waits for a confirmation" },
    ],
  });
  const reconcile = operation({
    id: "reconcileAdminClients",
    method: "POST",
    path: `${BASE}/reconcile`,
    summary: "Compare the registry with the platform's listing now",
    tags,
    auth: manage,
    response: Reconciled,
  });
  const startExport = operation({
    id: "startAdminClientExport",
    method: "POST",
    path: `${BASE}/{client}/export`,
    summary: "Start an export of everything the application holds of a client",
    tags,
    auth: manage,
    params,
    status: 202,
    response: Run,
    errors: [
      NOT_FOUND,
      { status: 409, code: "CLIENT_NOT_EXPORTABLE", message: "the client's data cannot be exported in its state" },
    ],
  });
  const readExport = operation({
    id: "getAdminClientExport",
    method: "GET",
    path: `${BASE}/{client}/export`,
    summary: "Read the latest export of a client: its state and its files",
    tags,
    auth: manage,
    params,
    response: ExportView,
    errors: [{ status: 404, code: "NOT_FOUND", message: "the client has no export" }],
  });
  const purge = operation({
    id: "purgeAdminClientWithoutExport",
    method: "POST",
    path: `${BASE}/{client}/purge-without-export`,
    summary: "Let the purge of an offboarding start without its export",
    tags,
    auth: manage,
    params,
    body: PurgeBody,
    response: Client,
    errors: [
      NOT_FOUND,
      { status: 422, code: "CONFIRMATION_MISMATCH", message: "the confirmation is not the client's code" },
      { status: 409, code: "NOTHING_TO_FORCE", message: "the client is not offboarding without an export" },
    ],
  });

  const failed = (logger: Logger, op: string, e: LifecycleError): Result<never, ServiceError> => {
    if (e.kind !== "use-case") return internal(logger, op, e.kind, e.message);
    return e.error.httpStatus >= 500 ? internal(logger, op, e.error.code, e.error.message) : err(e.error);
  };

  /** The refusal when what the operator typed is not the client's code. */
  const confirmed = (raw: string, typed: string): Result<never, ServiceError> | undefined => {
    const client = clientOf(raw);
    return client.ok && typed !== client.value
      ? err(serviceError(422, "CONFIRMATION_MISMATCH", "Type the client's code to confirm."))
      : undefined;
  };

  return {
    section: adminSection({
      id: "clients",
      title: "Clients",
      path: "/admin/clients",
      permission: view.permission,
      icon: "i-lucide-building-2",
      description:
        "The clients the application serves, their states, failed transitions, exports and the proofs of purges.",
      operatorsOnly: true,
      operations: [list, get, retry, confirmDate, reconcile, startExport, readExport, purge],
    }),
    bind(registry: ClientsAdminPort, logger: Logger): readonly BoundOperation[] {
      const opts = { logger, module: "admin" };
      const viewOf = async (op: string, client: ClientId): Promise<Result<ClientView, ServiceError>> => {
        registry.forget(client);
        const row = await registry.state(client);
        if (!row.ok) return failed(logger, op, row.error);
        return row.value === undefined ? err(noSuchClient) : ok(clientViewOf(row.value));
      };
      const act = async (
        op: string,
        raw: string,
        f: (client: ClientId) => Promise<Result<void, LifecycleError>>,
      ): Promise<Result<ClientView, ServiceError>> => {
        const client = clientOf(raw);
        if (!client.ok) return client;
        const done = await f(client.value);
        return done.ok ? viewOf(op, client.value) : failed(logger, op, done.error);
      };
      return [
        bind(
          list,
          async () => {
            const all = await registry.listClients();
            return all.ok ? ok({ items: all.value.map(clientViewOf) }) : failed(logger, list.id, all.error);
          },
          opts,
        ),
        bind(
          get,
          async ({ params: p }) => {
            const client = clientOf(p.client);
            if (!client.ok) return client;
            const row = await viewOf(get.id, client.value);
            if (!row.ok) return row;
            const proofs = await registry.proofs(client.value);
            if (!proofs.ok) return failed(logger, get.id, proofs.error);
            return ok({ client: row.value, proofs: proofs.value.map(purgeRecordViewOf) });
          },
          opts,
        ),
        bind(
          retry,
          ({ ctx, params: p }) => act(retry.id, p.client, (c) => registry.retryTransition(ctx, c)),
          opts,
        ),
        bind(
          confirmDate,
          async ({ ctx, params: p, body }) =>
            confirmed(p.client, body.confirm) ?? act(confirmDate.id, p.client, (c) => registry.confirmPurgeDate(ctx, c)),
          opts,
        ),
        bind(
          reconcile,
          async () => {
            const r = await registry.reconcile();
            if (!r.ok) return failed(logger, reconcile.id, r.error);
            const { listed, differences, failures, purges, reports } = r.value;
            return ok({ listed, differences, failures, purges, reports });
          },
          opts,
        ),
        bind(
          startExport,
          async ({ ctx, params: p }) => {
            const client = clientOf(p.client);
            if (!client.ok) return client;
            const moved = forClient(ctx, client.value);
            const started = await registry.startExport(moved);
            if (!started.ok) return failed(logger, startExport.id, started.error);
            const latest = await registry.latestExport(moved);
            if (!latest.ok) return failed(logger, startExport.id, latest.error);
            if (latest.value === undefined) {
              return internal(logger, startExport.id, "EXPORT_RUN_MISSING", "the started export has no run");
            }
            return ok(reply(latest.value.run, { Location: registry.longRuns.path(started.value) }));
          },
          opts,
        ),
        bind(
          readExport,
          async ({ ctx, params: p }) => {
            const client = clientOf(p.client);
            if (!client.ok) return client;
            const found = await registry.latestExport(forClient(ctx, client.value));
            if (!found.ok) return failed(logger, readExport.id, found.error);
            return found.value === undefined
              ? err(serviceError(404, "NOT_FOUND", "There is no export."))
              : ok(found.value);
          },
          opts,
        ),
        bind(
          purge,
          async ({ ctx, params: p, body }) =>
            confirmed(p.client, body.confirm) ?? act(purge.id, p.client, (c) => registry.purgeWithoutExport(ctx, c)),
          opts,
        ),
      ];
    },
    fileRoutes(registry: ClientsAdminPort, logger: Logger): readonly Route[] {
      return [
        route({
          method: "GET",
          path: `${BASE}/{client}/export/files/{hook}/{name}`,
          module: "admin",
          auth: { context: true },
          handler: async (_req, c) => {
            const ctx = c.ctx as Context;
            if (!isPlatformOperator(ctx) || !hasPermission(ctx, manage.permission)) {
              return problem(
                serviceError(403, "FORBIDDEN", `this is for platform operators with ${manage.permission}`),
              );
            }
            const client = clientOf(c.params["client"] ?? "");
            if (!client.ok) return problem(client.error);
            const file = await registry.readExportFile(
              forClient(ctx, client.value),
              c.params["hook"] ?? "",
              c.params["name"] ?? "",
            );
            if (file.ok) return download(file.value);
            if (file.error.httpStatus < 500) return problem(file.error);
            const hidden = internal(logger, "readAdminClientExportFile", file.error.code, file.error.message);
            return problem(hidden.ok ? noSuchClient : hidden.error);
          },
        }),
      ];
    },
  };
}
