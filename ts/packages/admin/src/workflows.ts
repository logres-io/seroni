import type { ApplicationCode, Instant, Logger, Permission, Result, ServiceError } from "@seroni/core";
import { err, formatRfc3339, ok, parseRfc3339, serviceError } from "@seroni/core";
import {
  Arr,
  Bool,
  DateTime,
  Dflt,
  Int,
  Int32,
  Json,
  MapOf,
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
import type { Static } from "@seroni/schema";
import type { RunState, RunView, TransitionView, WaitView, Workflows } from "@seroni/workflow";
import { adminPermission, adminSection, type AdminSection } from "./section.ts";
import { internal } from "./wire.ts";

const Stage = Rec("AdminWorkflowStage", { key: Str(), label: Str() });
const Wait = Rec("AdminWorkflowWait", {
  token: Str(),
  stateName: Opt(Str()),
  waiting: Bool(),
  timeoutAt: Opt(DateTime()),
  assigneeRole: Opt(Str()),
  assigneePrincipal: Opt(Str()),
  label: Opt(Str()),
  createdAt: DateTime(),
});
const Run = Rec("AdminWorkflowRun", {
  id: Str(),
  clientId: Str(),
  workflow: Str(),
  version: Int32(),
  state: Str(),
  currentState: Str(),
  stage: Opt(Str()),
  stages: Opt(Arr(Stage)),
  startedBy: Opt(Str()),
  correlationId: Str(),
  transitions: Int32(),
  stateAttempts: Opt(Int32()),
  wakeAt: Opt(DateTime()),
  createdAt: DateTime(),
  startedAt: Opt(DateTime()),
  updatedAt: DateTime(),
  finishedAt: Opt(DateTime()),
  deadlineAt: Opt(DateTime()),
  cancelRequested: Bool(),
  cancelReason: Opt(Str()),
  purgeWhenFinished: Bool(),
  purged: Bool(),
  errorCode: Opt(Str()),
  errorStep: Opt(Str()),
  errorMessage: Opt(Str()),
  attributes: Opt(MapOf(Str())),
  activeWaits: Opt(Arr(Wait)),
  topic: Opt(Str()),
});
export type AdminWorkflowRun = Static<typeof Run>;
const RunPage = Rec("AdminWorkflowRunPage", { items: Arr(Run), nextCursor: Opt(Str()) });
const Transition = Rec("AdminWorkflowTransition", {
  seq: Int32(),
  stateName: Str(),
  stateKind: Str(),
  outcome: Str(),
  nextState: Opt(Str()),
  signalToken: Opt(Str()),
  attempts: Int32(),
  errorCode: Opt(Str()),
  errorMessage: Opt(Str()),
  actorId: Opt(Str()),
  startedAt: DateTime(),
  finishedAt: DateTime(),
  durationMs: Int(),
});
const RunDetail = Rec("AdminWorkflowRunDetail", {
  run: Run,
  transitions: Arr(Transition),
  mermaid: Opt(Str()),
});
const Payload = Rec("AdminWorkflowPayload", {
  runId: Str(),
  purged: Bool(),
  input: Opt(Json()),
  data: Opt(Json()),
  pinnedFlags: Opt(Json()),
  output: Opt(Json()),
});
const Definitions = Rec("AdminWorkflowDefinitions", {
  items: Arr(
    Rec("AdminWorkflowDefinition", {
      name: Str(),
      description: Opt(Str()),
      version: Int32(),
      initialState: Str(),
      states: Arr(Str()),
      stages: Opt(Arr(Stage)),
      purgeWhenFinished: Bool(),
      allowManualSignal: Bool(),
      mermaid: Str(),
    }),
  ),
});
const ReasonBody = Rec("AdminWorkflowReasonBody", { reason: Text({ maxLength: 500 }) });
const SignalBody = Rec("AdminWorkflowSignalBody", {
  token: Text({ notBlank: true, maxLength: 255 }),
  payload: Opt(Json()),
  reason: Text({ notBlank: true, maxLength: 500 }),
});

const NOT_FOUND = { status: 404, code: "WORKFLOW_NOT_FOUND", message: "workflow run not found" };

/** What the section calls; `Workflows` has it. */
export type WorkflowsAdminPort = Pick<
  Workflows,
  | "list"
  | "definitions"
  | "detail"
  | "payload"
  | "operatorRetry"
  | "operatorCancel"
  | "operatorWake"
  | "operatorSignal"
>;

export interface WorkflowsAdmin {
  readonly section: AdminSection;
  bind(workflows: WorkflowsAdminPort, logger: Logger): readonly BoundOperation[];
}

/** List and inspect runs, transitions, waits and diagrams. */
export function workflowsView(application: ApplicationCode): Permission {
  return adminPermission(application, "workflows", "view");
}
/** Reveal a run's input, data, pinned flags and output; every reveal is audited. */
export function workflowsInspectPayload(application: ApplicationCode): Permission {
  return adminPermission(application, "workflows", "inspect-payload");
}
/** Retry a failed run and wake a stranded one. */
export function workflowsRetry(application: ApplicationCode): Permission {
  return adminPermission(application, "workflows", "retry");
}
export function workflowsCancel(application: ApplicationCode): Permission {
  return adminPermission(application, "workflows", "cancel");
}
/** Answer a waiting run by hand, where the workflow allows it. */
export function workflowsSignal(application: ApplicationCode): Permission {
  return adminPermission(application, "workflows", "signal");
}

function at(i: Instant | undefined): string | undefined {
  return i === undefined ? undefined : formatRfc3339(i);
}

function defined<T extends Record<string, unknown>>(o: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

function waitOf(w: WaitView): Static<typeof Wait> {
  return defined({ ...w, timeoutAt: at(w.timeoutAt), createdAt: formatRfc3339(w.createdAt) });
}

function runOf(r: RunView): AdminWorkflowRun {
  return defined({
    ...r,
    stateAttempts: r.stateAttempts === 0 ? undefined : r.stateAttempts,
    wakeAt: at(r.wakeAt),
    createdAt: formatRfc3339(r.createdAt),
    startedAt: at(r.startedAt),
    updatedAt: formatRfc3339(r.updatedAt),
    finishedAt: at(r.finishedAt),
    deadlineAt: at(r.deadlineAt),
    activeWaits: r.activeWaits?.map(waitOf),
  });
}

function transitionOf(t: TransitionView): Static<typeof Transition> {
  return { ...t, startedAt: formatRfc3339(t.startedAt), finishedAt: formatRfc3339(t.finishedAt) };
}

/**
 * The `workflows` section (workflows contract section 10). A platform operator sees the runs of
 * every client; anybody else only those of their own client.
 */
export function workflowsAdmin(application: ApplicationCode): WorkflowsAdmin {
  const gate = (permission: Permission) => ({ context: true, permission }) as const;
  const view = gate(workflowsView(application));
  const retryGate = gate(workflowsRetry(application));
  const tags = ["admin"];
  const params = { id: Str() };

  const list = operation({
    id: "listAdminWorkflows",
    method: "GET",
    path: "/api/admin/workflows",
    tags,
    auth: view,
    query: {
      workflow: Opt(Str()),
      state: Opt(Str()),
      attr: Opt(Str()),
      overdue: Opt(Str()),
      since: Opt(Str()),
      clientId: Opt(Str()),
      after: Opt(Str()),
      limit: Dflt(Int32(), 25),
    },
    response: RunPage,
  });
  const definitions = operation({
    id: "listAdminWorkflowDefinitions",
    method: "GET",
    path: "/api/admin/workflows/definitions",
    tags,
    auth: view,
    response: Definitions,
  });
  const get = operation({
    id: "getAdminWorkflow",
    method: "GET",
    path: "/api/admin/workflows/{id}",
    tags,
    auth: view,
    params,
    response: RunDetail,
    errors: [NOT_FOUND],
  });
  const payload = operation({
    id: "getAdminWorkflowPayload",
    method: "GET",
    path: "/api/admin/workflows/{id}/payload",
    tags,
    auth: gate(workflowsInspectPayload(application)),
    params,
    response: Payload,
    errors: [NOT_FOUND],
  });
  const retry = operation({
    id: "retryAdminWorkflow",
    method: "POST",
    path: "/api/admin/workflows/{id}/retry",
    tags,
    auth: retryGate,
    params,
    body: ReasonBody,
    response: Run,
    errors: [
      NOT_FOUND,
      { status: 409, code: "WORKFLOW_BUSY", message: "workflow run is advancing" },
      { status: 409, code: "WORKFLOW_NOT_FAILED", message: "only failed non-purged runs can be retried" },
    ],
  });
  const cancel = operation({
    id: "cancelAdminWorkflow",
    method: "POST",
    path: "/api/admin/workflows/{id}/cancel",
    tags,
    auth: gate(workflowsCancel(application)),
    params,
    body: ReasonBody,
    response: Run,
    errors: [NOT_FOUND],
  });
  const wake = operation({
    id: "wakeAdminWorkflow",
    method: "POST",
    path: "/api/admin/workflows/{id}/wake",
    tags,
    auth: retryGate,
    params,
    response: Run,
    errors: [NOT_FOUND],
  });
  const signal = operation({
    id: "signalAdminWorkflow",
    method: "POST",
    path: "/api/admin/workflows/{id}/signal",
    tags,
    auth: gate(workflowsSignal(application)),
    params,
    body: SignalBody,
    response: Run,
    errors: [
      { status: 404, code: "WORKFLOW_NOT_FOUND", message: "workflow run or wait not found" },
      { status: 409, code: "WORKFLOW_SIGNAL_NOT_ALLOWED", message: "manual signal not enabled for this workflow" },
    ],
  });

  return {
    section: adminSection({
      id: "workflows",
      title: "Workflows",
      path: "/admin/workflows",
      permission: view.permission,
      icon: "i-lucide-git-branch",
      description: "Durable workflow runs, state diagrams, transitions, and operator recovery.",
      operations: [list, definitions, get, payload, retry, cancel, wake, signal],
    }),
    bind(wf: WorkflowsAdminPort, logger: Logger): readonly BoundOperation[] {
      const opts = { logger, module: "admin" };
      const failed = (op: string, e: ServiceError): Result<never, ServiceError> =>
        e.httpStatus >= 500 ? internal(logger, op, e.code, e.message) : err(e);
      // As Go answers the two reads. The document says WORKFLOW_NOT_FOUND, which only the actions answer.
      const missing = err(serviceError(404, "NOT_FOUND", "Workflow run not found."));
      const runAnswer = (op: string, r: Result<RunView, ServiceError>): Result<AdminWorkflowRun, ServiceError> =>
        r.ok ? ok(runOf(r.value)) : failed(op, r.error);
      return [
        bind(
          list,
          async ({ ctx, query }) => {
            const text = (v: string | undefined): string => v?.trim() ?? "";
            const overdue = text(query.overdue).toLowerCase();
            const attr = text(query.attr);
            const eq = attr.indexOf("=");
            const since = parseRfc3339(text(query.since));
            const state = text(query.state);
            const page = await wf.list(ctx, {
              allClients: isPlatformOperator(ctx),
              clientId: text(query.clientId),
              workflow: text(query.workflow),
              ...(state !== "" ? { state: state as RunState } : {}),
              overdue: overdue === "true" || overdue === "1",
              after: text(query.after),
              limit: query.limit,
              ...(eq >= 0
                ? { attrName: attr.slice(0, eq).trim(), attrValue: attr.slice(eq + 1).trim() }
                : { attrName: attr }),
              ...(since.ok ? { since: since.value } : {}),
            });
            if (!page.ok) return failed(list.id, page.error);
            return ok({
              items: page.value.items.map(runOf),
              ...(page.value.nextCursor !== undefined ? { nextCursor: page.value.nextCursor } : {}),
            });
          },
          opts,
        ),
        bind(definitions, () => ok({ items: wf.definitions() }), opts),
        bind(
          get,
          async ({ ctx, params: p }) => {
            const d = await wf.detail(ctx, p.id, isPlatformOperator(ctx));
            if (!d.ok) return failed(get.id, d.error);
            if (d.value === undefined) return missing;
            return ok({
              run: runOf(d.value.run),
              transitions: d.value.transitions.map(transitionOf),
              ...(d.value.mermaid !== undefined ? { mermaid: d.value.mermaid } : {}),
            });
          },
          opts,
        ),
        bind(
          payload,
          async ({ ctx, params: p }) => {
            const d = await wf.payload(ctx, p.id, isPlatformOperator(ctx));
            if (!d.ok) return failed(payload.id, d.error);
            return d.value === undefined ? missing : ok(reply(d.value, { "Cache-Control": "no-store" }));
          },
          opts,
        ),
        bind(
          retry,
          async ({ ctx, params: p, body }) =>
            runAnswer(retry.id, await wf.operatorRetry(ctx, p.id, body.reason, isPlatformOperator(ctx))),
          opts,
        ),
        bind(
          cancel,
          async ({ ctx, params: p, body }) =>
            runAnswer(cancel.id, await wf.operatorCancel(ctx, p.id, body.reason, isPlatformOperator(ctx))),
          opts,
        ),
        bind(
          wake,
          async ({ ctx, params: p }) =>
            runAnswer(wake.id, await wf.operatorWake(ctx, p.id, isPlatformOperator(ctx))),
          opts,
        ),
        bind(
          signal,
          async ({ ctx, params: p, body }) =>
            runAnswer(
              signal.id,
              await wf.operatorSignal(ctx, p.id, body.token, body.payload ?? {}, body.reason, isPlatformOperator(ctx)),
            ),
          opts,
        ),
      ];
    },
  };
}
