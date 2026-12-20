/**
 * The `workflows` section's pages (Go `workflows.go` and `workflows.templ`): the list of runs, a run's drawer or
 * page with its diagram, active waits and transition waterfall, and the actions on a run: retry, wake, cancel and
 * the payload reveal. Each action is shown only to a viewer who holds its operation's permission, and its route
 * refuses a viewer who does not before any operation is called.
 *
 * URLs are built here from the section's own path, one id as one encoded path segment and constant action names;
 * every Datastar expression is a constant; no text is ever written as markup.
 */
import {
  Alert,
  Button,
  CursorPager,
  DataTable,
  LocalTime,
  PageHeader,
  TableToolbar,
  TD,
  TR,
  Diagram,
  type BadgeVariant,
} from "@seroni/kit";
import { FlashKind, fragment, h, id, isDatastar, type Flash, type Html } from "@seroni/views";
import {
  applyButton,
  badge,
  closeButton,
  drawerFrame,
  drawerSignalAttrs,
  emptyIf,
  failureAlert,
  instantOf,
  recordLink,
  textFilter,
  toolbar,
} from "../components.ts";
import { DIALOGS_ID, DRAWER_ID, LIST_REGION_ID } from "../ids.ts";
import { ACTIVITY, WORKFLOWS, sectionPath, type AdminFailure, type Kernel, type SectionPage, type Translate, type Viewer } from "../kernel.ts";
import { encodeQuery, readList, recordHref, rowId, withSummary, type ListQuery } from "../lists.ts";
import { readWfDetail, readWfPayload, readWfRun, type WfDetailView, type WfPayloadView, type WfRunView } from "../wire-workflows.ts";
import { readPage, type PageOf } from "../wire.ts";

const OP_LIST = "listAdminWorkflows";
const OP_GET = "getAdminWorkflow";
const OP_PAYLOAD = "getAdminWorkflowPayload";
const OP_RETRY = "retryAdminWorkflow";
const OP_WAKE = "wakeAdminWorkflow";
const OP_CANCEL = "cancelAdminWorkflow";

const PAYLOAD_DIALOG_ID = "admin-wf-payload";
const DIAGRAM_SCRIPT = "fc-diagram.js";
const MERMAID_BUNDLE = "mermaid.min.js";

/** Posts an action's form through Datastar and never retries it. */
const POST_ACTION = "@post(el.action, {contentType: 'form', retryMaxCount: 0})";

/** The most a reason's form may be: the operation allows 500 characters. */
const MAX_FORM_BYTES = 16 * 1024;

/** What the viewer may do with a run. */
interface Actions {
  readonly canRetry: boolean;
  readonly canCancel: boolean;
  readonly canInspect: boolean;
  readonly hasActivityLink: boolean;
}

function actionsFor(k: Kernel, v: Viewer): Actions {
  return {
    canRetry: k.can(v.ctx, OP_RETRY),
    canCancel: k.can(v.ctx, OP_CANCEL),
    canInspect: k.can(v.ctx, OP_PAYLOAD),
    hasActivityLink: k.serves(ACTIVITY),
  };
}

function stateVariant(state: string): BadgeVariant {
  switch (state) {
    case "COMPLETED":
      return "success";
    case "FAILED":
      return "destructive";
    case "RUNNING":
      return "info";
    case "WAITING":
    case "RETRYING":
      return "warn";
    default:
      return "secondary";
  }
}

/** Whether a run is over: nothing is left to wake or cancel. */
function isFinished(state: string): boolean {
  return state === "COMPLETED" || state === "FAILED" || state === "CANCELLED";
}

/** The reason a run was cancelled for, or asked to stop for: the caller's own text. `""` for a run that was neither. */
function cancelReason(r: WfRunView): string {
  if (r.state !== "CANCELLED" && !r.cancelRequested) return "";
  return r.cancelReason;
}

function filters(t: Translate, q: ListQuery): Html {
  return h(
    "div",
    { class: "flex flex-col gap-3" },
    textFilter("workflow", t("admin.workflows.workflow"), q.get("workflow"), ""),
    textFilter("state", t("admin.workflows.state"), q.get("state"), "FAILED"),
    textFilter("attr", t("admin.workflows.attr"), q.get("attr"), t("admin.workflows.attr.placeholder")),
    applyButton(t),
  );
}

function listContent(t: Translate, q: ListQuery, page: PageOf<WfRunView>, f: AdminFailure | undefined): Html {
  return h(
    "div",
    drawerSignalAttrs(),
    PageHeader({ title: t("admin.section.workflows.title"), subtitle: t("admin.workflows.subtitle") }),
    h(
      "div",
      { id: id(LIST_REGION_ID), class: "flex flex-col gap-4" },
      TableToolbar(toolbar(q, "", filters(t, q))),
      f !== undefined
        ? failureAlert(t, f)
        : fragment(
            DataTable(
              {
                id: "admin-workflows",
                bodyId: "admin-rows",
                columns: [
                  { label: t("admin.workflows.workflow") },
                  { label: t("admin.workflows.state") },
                  { label: t("admin.workflows.current_state") },
                  { label: t("admin.workflows.transitions"), class: "text-right" },
                  { label: t("admin.workflows.updated") },
                ],
                empty: emptyIf(page.items.length === 0, t("admin.workflows.empty")),
              },
              ...page.items.map((r) =>
                TR(
                  { id: `row-${rowId(r.id)}` },
                  TD({ class: "fc-code" }, recordLink(recordHref(q.path, r.id), r.id, `${r.workflow} (${r.id})`)),
                  TD({}, badge(stateVariant(r.state), r.state)),
                  TD({ class: "fc-code" }, r.currentState),
                  TD({ class: "text-right" }, String(r.transitions)),
                  TD({}, LocalTime({ at: instantOf(r.updatedAt) })),
                ),
              ),
            ),
            CursorPager(withSummary(t, q.pager(page.nextCursor), page.items.length)),
          ),
    ),
    drawerFrame(t, t("admin.workflows.run")),
  );
}

/** An action's form: a post to the run's own route, through Datastar. */
function actionForm(runId: string, action: "retry" | "wake" | "cancel" | "payload", variant: "primary" | "outline", label: string): Html {
  return h(
    "form",
    { method: "post", action: `${recordHref(sectionPath(WORKFLOWS), runId)}/${action}`, "data-on:submit__prevent": POST_ACTION },
    Button({ type: "submit", variant, size: "sm" }, label),
  );
}

function detailBody(t: Translate, d: WfDetailView, act: Actions, bundle: string): Html {
  const run = d.run;
  const reason = cancelReason(run);
  const open = !isFinished(run.state);
  return fragment(
    h(
      "div",
      { class: "flex flex-wrap items-center gap-2" },
      badge(stateVariant(run.state), run.state),
      h("span", { class: "fc-code text-xs text-muted-foreground" }, run.currentState),
      act.hasActivityLink && run.correlationId !== ""
        ? Button(
            {
              variant: "outline",
              size: "sm",
              href: `${sectionPath(ACTIVITY)}?${encodeQuery([["correlationId", run.correlationId]])}`,
            },
            t("admin.workflows.view_activity"),
          )
        : null,
    ),
    run.errorMessage !== "" ? Alert({ variant: "destructive", icon: "circle-x", title: run.errorCode, description: run.errorMessage }) : null,
    reason !== "" ? Alert({ variant: "neutral", icon: "ban", title: t("admin.workflows.reason"), description: reason }) : null,
    h(
      "div",
      { class: "flex flex-wrap gap-2" },
      act.canRetry && run.state === "FAILED" && !run.purged ? actionForm(run.id, "retry", "primary", t("admin.workflows.retry")) : null,
      act.canRetry && open ? actionForm(run.id, "wake", "outline", t("admin.workflows.wake")) : null,
      act.canCancel && open && !run.cancelRequested ? actionForm(run.id, "cancel", "outline", t("admin.workflows.cancel")) : null,
      act.canInspect ? actionForm(run.id, "payload", "outline", t("admin.workflows.payload.reveal")) : null,
    ),
    d.mermaid !== ""
      ? h(
          "section",
          { class: "flex flex-col gap-2" },
          h("h3", { class: "text-sm font-semibold text-foreground" }, t("admin.workflows.diagram")),
          Diagram({ label: run.workflow, bundle }, d.mermaid),
        )
      : null,
    run.activeWaits.length > 0
      ? h(
          "section",
          { class: "flex flex-col gap-2" },
          h("h3", { class: "text-sm font-semibold text-foreground" }, t("admin.workflows.waits")),
          DataTable(
            {
              id: "admin-wf-waits",
              columns: [{ label: t("admin.workflows.token") }, { label: t("admin.workflows.assignee") }, { label: t("admin.workflows.timeout") }],
            },
            ...run.activeWaits.map((w) =>
              TR(
                {},
                TD({ class: "fc-code" }, w.token),
                TD({}, w.assigneePrincipal !== "" ? w.assigneePrincipal : w.assigneeRole),
                TD({}, w.timeoutAt !== "" ? LocalTime({ at: instantOf(w.timeoutAt) }) : null),
              ),
            ),
          ),
        )
      : null,
    h(
      "section",
      { class: "flex flex-col gap-2" },
      h("h3", { class: "text-sm font-semibold text-foreground" }, t("admin.workflows.waterfall")),
      DataTable(
        {
          id: "admin-wf-transitions",
          columns: [
            { label: t("admin.workflows.seq") },
            { label: t("admin.workflows.current_state") },
            { label: t("admin.workflows.outcome") },
            { label: t("admin.workflows.next") },
            { label: t("admin.workflows.attempts"), class: "text-right" },
            { label: t("admin.workflows.duration"), class: "text-right" },
          ],
          empty: emptyIf(d.transitions.length === 0, t("admin.workflows.no_transitions")),
        },
        ...d.transitions.map((tr) =>
          TR(
            {},
            TD({}, String(tr.seq)),
            TD({ class: "fc-code" }, tr.stateName),
            TD({}, tr.outcome),
            TD({ class: "fc-code" }, tr.nextState),
            TD({ class: "text-right" }, String(tr.attempts)),
            TD({ class: "text-right" }, `${tr.durationMs}ms`),
          ),
        ),
      ),
    ),
  );
}

function drawerContent(t: Translate, d: WfDetailView, act: Actions, bundle: string): Html {
  return h(
    "div",
    { class: "flex flex-col gap-4" },
    h(
      "div",
      { class: "flex items-center justify-between gap-2 border-b border-border p-4" },
      h(
        "div",
        null,
        h("h2", { class: "text-base font-semibold text-foreground" }, d.run.workflow),
        h("p", { class: "fc-code text-xs text-muted-foreground" }, d.run.id),
      ),
      closeButton(t),
    ),
    h("div", { class: "flex flex-col gap-4" }, detailBody(t, d, act, bundle)),
  );
}

function detailPage(t: Translate, d: WfDetailView, act: Actions, bundle: string, payload: WfPayloadView | undefined): Html {
  return h(
    "div",
    { class: "flex flex-col gap-4" },
    PageHeader({ title: d.run.workflow, subtitle: d.run.id }),
    detailBody(t, d, act, bundle),
    payload !== undefined ? payloadDialog(t, payload) : null,
  );
}

/**
 * Go `prettyAny`: `json.MarshalIndent(v, "", "  ")` of the decoded value, so object keys sorted (Go writes a map's
 * keys in order) and `<`, `>`, `&`, U+2028 and U+2029 escaped as `\u003c` and so on (Go's HTML-safe encoder).
 * Empty for an absent or null value.
 */
const ENC = new TextEncoder();

/** Go's order of a map's keys: bytewise over UTF-8 (JavaScript's default sort compares UTF-16 code units). */
function utf8Order(a: string, b: string): number {
  const x = ENC.encode(a);
  const y = ENC.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return x.length - y.length;
}

export function prettyAny(value: unknown): string {
  if (value === undefined || value === null) return "";
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v !== null && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v).sort(utf8Order)) {
        // a key that is a property of Object.prototype ("__proto__") is defined, not assigned
        Object.defineProperty(out, k, { value: sorted((v as Record<string, unknown>)[k]), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(sorted(value), null, 2).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function payloadPart(heading: string, value: unknown): Html | null {
  const text = prettyAny(value);
  if (text === "") return null;
  return h("div", null, h("h4", { class: "text-xs font-medium text-muted-foreground" }, heading), h("pre", { class: "fc-code-block mt-1" }, h("code", null, text)));
}

function payloadDialog(t: Translate, p: WfPayloadView): Html {
  return h(
    "div",
    { id: id(PAYLOAD_DIALOG_ID), class: "flex flex-col gap-3 rounded-md border border-border bg-card p-4" },
    h("h3", { class: "text-sm font-semibold text-foreground" }, t("admin.workflows.payload.title")),
    h("p", { class: "text-sm text-muted-foreground" }, t("admin.workflows.payload.description")),
    p.purged
      ? h("p", { class: "text-sm text-muted-foreground" }, t("admin.workflows.payload.purged"))
      : fragment(
          payloadPart(t("admin.workflows.payload.input"), p.input),
          payloadPart(t("admin.workflows.payload.data"), p.data),
          payloadPart(t("admin.workflows.payload.flags"), p.pinnedFlags),
          payloadPart(t("admin.workflows.payload.output"), p.output),
        ),
  );
}

/** The text of a finished action, by the key the redirect carries; `""` for a key this page does not know. */
function doneMessage(t: Translate, key: string): string {
  switch (key) {
    case "retried":
      return t("admin.workflows.done.retried");
    case "woken":
      return t("admin.workflows.done.woken");
    case "cancelled":
      return t("admin.workflows.done.cancelled");
    default:
      return "";
  }
}

/** The reason of an action's form, trimmed; `""` when the body is no form, too large or has none. */
async function readReason(req: Request): Promise<string> {
  const type = (req.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded" || req.body === null) return "";
  const reader = req.body.getReader();
  const bytes = new Uint8Array(MAX_FORM_BYTES);
  let size = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    if (size + part.value.byteLength > MAX_FORM_BYTES) {
      await reader.cancel();
      return "";
    }
    bytes.set(part.value, size);
    size += part.value.byteLength;
  }
  const text = new TextDecoder().decode(bytes.subarray(0, size));
  return (new URLSearchParams(text).get("reason") ?? "").trim();
}

async function list(k: Kernel, v: Viewer): Promise<Response> {
  const q = readList(v.req, v.section.path, "workflow", "state", "attr", "overdue");
  const d = await k.call(v, OP_LIST, readPage(readWfRun), { query: k.operationQuery(q, "workflow", "state", "attr", "overdue") });
  const flashes: Flash[] = [];
  const done = new URL(v.req.url).searchParams.get("done") ?? "";
  if (done !== "") {
    const message = doneMessage(v.t, done);
    if (message !== "") flashes.push({ kind: FlashKind.SUCCESS, summary: message });
  }
  return k.list(v, v.t("admin.section.workflows.title"), listContent(v.t, q, d.value, d.failure), { flashes });
}

async function detail(k: Kernel, v: Viewer, runId: string): Promise<Response> {
  const d = await k.call(v, OP_GET, readWfDetail, { path: { id: runId } });
  const act = actionsFor(k, v);
  const bundle = k.assetUrl(MERMAID_BUNDLE);
  const title = d.value.run.workflow !== "" ? `${d.value.run.workflow} (${d.value.run.id})` : runId;
  return k.record(v, runId, title, d.failure, drawerContent(v.t, d.value, act, bundle), detailPage(v.t, d.value, act, bundle, undefined), {
    scripts: [DIAGRAM_SCRIPT],
  });
}

/** What follows an action: the failure as a flash, or the run's drawer again and a done flash; a form post is sent back to the list. */
async function actionDone(k: Kernel, v: Viewer, runId: string, doneKey: string, f: AdminFailure | undefined): Promise<Response> {
  if (isDatastar(v.req)) {
    let drawer: Html | undefined;
    if (f === undefined) {
      const d = await k.call(v, OP_GET, readWfDetail, { path: { id: runId } });
      if (d.failure === undefined) drawer = drawerContent(v.t, d.value, actionsFor(k, v), k.assetUrl(MERMAID_BUNDLE));
    }
    return k.stream(v, (p) => {
      if (f !== undefined) {
        p.flash(FlashKind.ERROR, v.t("admin.failure.title"), f.message);
        return;
      }
      if (drawer !== undefined) p.inner(`#${DRAWER_ID}`, drawer);
      p.flash(FlashKind.SUCCESS, doneMessage(v.t, doneKey), "");
    });
  }
  if (f !== undefined) return k.render(v, runId, [], failureAlert(v.t, f), { status: f.status });
  return new Response(null, { status: 303, headers: { Location: `${sectionPath(WORKFLOWS)}?${encodeQuery([["done", doneKey]])}` } });
}

/** Retry and cancel take the form's reason; wake takes none. */
async function act(k: Kernel, v: Viewer, runId: string, opId: string, permissionOp: string, doneKey: string, withReason: boolean): Promise<Response> {
  if (!k.can(v.ctx, permissionOp)) return k.refuse(v);
  const reason = withReason ? await readReason(v.req) : "";
  const res = await k.call(v, opId, readWfRun, { path: { id: runId }, ...(withReason ? { body: { reason } } : {}) });
  return actionDone(k, v, runId, doneKey, res.failure);
}

async function payload(k: Kernel, v: Viewer, runId: string): Promise<Response> {
  if (!k.can(v.ctx, OP_PAYLOAD)) return k.refuse(v);
  const res = await k.call(v, OP_PAYLOAD, readWfPayload, { path: { id: runId } });
  const noStore = { noStore: true } as const;
  if (isDatastar(v.req)) {
    return k.stream(
      v,
      (p) => {
        if (res.failure !== undefined) p.flash(FlashKind.ERROR, v.t("admin.failure.title"), res.failure.message);
        else p.inner(`#${DIALOGS_ID}`, payloadDialog(v.t, res.value));
      },
      noStore,
    );
  }
  const d = await k.call(v, OP_GET, readWfDetail, { path: { id: runId } });
  if (d.failure !== undefined) return k.render(v, runId, [], failureAlert(v.t, d.failure), { ...noStore, status: d.failure.status });
  if (res.failure !== undefined) return k.render(v, runId, [], failureAlert(v.t, res.failure), { ...noStore, status: res.failure.status });
  return k.render(v, runId, [], detailPage(v.t, d.value, actionsFor(k, v), k.assetUrl(MERMAID_BUNDLE), res.value), {
    ...noStore,
    scripts: [DIAGRAM_SCRIPT],
  });
}

/** The `workflows` section's page: the list, a run's drawer or page, and its actions. */
export const workflowsPage: SectionPage = {
  id: WORKFLOWS,
  required: [OP_LIST, OP_GET],
  routes: [
    { method: "GET", path: "/admin/workflows", handler: (k, v) => list(k, v) },
    { method: "GET", path: "/admin/workflows/{id}", param: "id", handler: (k, v, p) => detail(k, v, p.value) },
    {
      method: "POST",
      path: "/admin/workflows/{id}/retry",
      param: "id",
      form: true,
      handler: (k, v, p) => act(k, v, p.value, OP_RETRY, OP_RETRY, "retried", true),
    },
    {
      method: "POST",
      path: "/admin/workflows/{id}/wake",
      param: "id",
      form: true,
      // as Go: waking a run takes the retry permission, which is the operation's own
      handler: (k, v, p) => act(k, v, p.value, OP_WAKE, OP_RETRY, "woken", false),
    },
    {
      method: "POST",
      path: "/admin/workflows/{id}/cancel",
      param: "id",
      form: true,
      handler: (k, v, p) => act(k, v, p.value, OP_CANCEL, OP_CANCEL, "cancelled", true),
    },
    { method: "POST", path: "/admin/workflows/{id}/payload", param: "id", form: true, handler: (k, v, p) => payload(k, v, p.value) },
  ],
};
