import {
  App,
  ApplicationCode,
  ClientId,
  CorrelationId,
  PrincipalId,
  Setting,
  createContext,
  err,
  memoryLogger,
  ok,
  parseRfc3339,
  serviceError,
  type Context,
  type Permission,
  type Result,
} from "@seroni/core";
import { declareAdmin, adminSection, type Admin, type AdminSection } from "@seroni/admin";
import { workflowsAdmin, type WorkflowsAdminPort } from "@seroni/admin/workflows";
import { activityAdmin, eventTypesAdmin, rolesAdmin, usersAdmin, type AdminPlatformPort } from "@seroni/admin/platform";
import { TestClient, compileApp, route, type ContextResolver, type Route } from "@seroni/http";
import { LocaleResolver } from "@seroni/i18n";
import { appShell, kitLook, type AppShellProps } from "@seroni/kit";
import { platformError, type PlatformError } from "@seroni/logres";
import { serveOperations, type BoundOperation, type CallInput, type OperationResult } from "@seroni/openapi";
import { FakeClock } from "@seroni/testing";
import { buildUi, type Ui } from "@seroni/ui";
import { h } from "@seroni/views";
import { AdminPages, type AdminPagesOptions } from "../src/index.ts";

export const APP = "orders";

/** The permission `{app}:admin:{section}:{action}`. */
export function perm(section: string, action: string): string {
  return `${APP}:admin:${section}:${action}`;
}

export function must<T, E>(r: Result<T, E>): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

/** What the stand-in platform answers, by `{method} {path template}`, and what it was asked. */
export class Platform {
  readonly calls = new Map<string, number>();
  /** An error to answer with instead of the canned answer, by `{method} {path template}`. */
  readonly fail = new Map<string, PlatformError>();
  /** The JSON body of the last call, by `{method} {path template}`. */
  readonly bodies = new Map<string, unknown>();
  /** The invitation link the stand-in platform hands out when asked for one: a credential the pages must show once. */
  readonly link = "https://orders.example/accept?token=s3cr3t-invite-token";
  readonly #answers = new Map<string, (pathParams: Readonly<Record<string, string>>, json: unknown) => unknown | undefined>();

  constructor() {
    const eventType = (extra: Record<string, unknown> = {}) => ({
      id: "et1",
      code: "orders:sales:order:placed",
      name: "Order placed",
      application: APP,
      subdomain: "sales",
      aggregate: "order",
      eventName: "placed",
      status: "CURRENT",
      specVersions: [{ version: "1.0", status: "CURRENT", schema: '{"type":"object"}' }],
      ...extra,
    });
    const role = (name: string, displayName: string, clientManaged: boolean, permissions: string[]) => ({
      id: `r-${name}`,
      name,
      applicationCode: APP,
      displayName,
      source: "CODE",
      clientManaged,
      permissions,
    });
    this.#answers.set("GET /api/event-types", () => ({ items: [eventType()] }));
    this.#answers.set("GET /api/event-types/{id}", (p) => (p["id"] === "et1" ? eventType() : undefined));
    const job = (extra: Record<string, unknown> = {}) => ({
      id: "j1",
      eventId: "e1",
      code: "orders:sales:order:placed",
      status: "FAILED",
      kind: "EVENT",
      targetUrl: "https://sub.example/hook",
      mode: "IMMEDIATE",
      createdAt: "2026-12-04T08:00:00Z",
      attemptCount: 1,
      protocol: "HTTP",
      lastError: "503 from subscriber",
      ...extra,
    });
    const event = {
      id: "e1",
      type: "orders:sales:order:placed",
      source: "orders",
      subject: "order/1",
      time: "2026-12-04T08:00:00Z",
      clientId: "acme",
    };
    this.#answers.set("GET /api/events", () => [event]);
    this.#answers.set("GET /api/events/{id}", (p) =>
      p["id"] === "e1" ? { ...event, data: { orderId: "o1" }, contextData: [{ key: "tenant", value: "acme" }] } : undefined,
    );
    this.#answers.set("GET /api/dispatch-jobs", () => [job()]);
    this.#answers.set("GET /api/dispatch-jobs/{id}", (p) => (p["id"] === "j1" ? job() : undefined));
    this.#answers.set("GET /api/dispatch-jobs/event/{eventId}", () => [job()]);
    this.#answers.set("GET /api/dispatch-jobs/{id}/attempts", () => [
      {
        attemptNumber: 1,
        attemptedAt: "2026-12-04T08:00:01Z",
        responseCode: 503,
        responseBody: "busy",
        success: false,
        errorMessage: "subscriber unavailable",
      },
    ]);
    this.#answers.set("GET /api/roles", () => ({
      roles: [
        role("orders:clerk", "Clerk", true, ["orders:orders:order:view", "orders:orders:order:create", "orders:orders:order:cancel"]),
        role("orders:admin", "Administrator", false, ["orders:orders:order:view"]),
      ],
    }));
    const user1 = {
      id: "u1",
      email: "ann@example.com",
      name: "Ann Smith",
      active: true,
      clientId: "acme",
      idpType: "INTERNAL",
      roles: ["orders:clerk"],
      invitation: "PENDING",
      createdAt: "2026-12-01T08:00:00Z",
    };
    const user2 = {
      id: "u2",
      email: "bob@example.com",
      name: "Bob Jones",
      active: true,
      clientId: "acme",
      idpType: "OIDC",
      roles: ["orders:admin"],
      createdAt: "2026-12-01T08:00:00Z",
      lastLoginAt: "2026-12-03T08:00:00Z",
    };
    const wantsLink = (json: unknown): boolean => (json as { returnInviteLink?: boolean } | undefined)?.returnInviteLink === true;
    this.#answers.set("GET /api/applications/{app}/users", () => ({ users: [user1, user2], total: 2 }));
    this.#answers.set("GET /api/applications/{app}/users/{id}", (p) => (p["id"] === "u1" ? user1 : p["id"] === "u2" ? user2 : undefined));
    this.#answers.set("GET /api/applications/{app}/invitations", () => ({
      invitations: [
        { userId: "u1", email: "ann@example.com", name: "Ann Smith", clientId: "acme", roles: ["orders:clerk"], status: "PENDING", createdAt: "2026-12-01T08:00:00Z" },
      ],
      total: 1,
    }));
    this.#answers.set("POST /api/applications/{app}/users", (_p, json) =>
      wantsLink(json) ? { id: "u3", invitationSent: false, inviteLink: this.link } : { id: "u3", invitationSent: true },
    );
    this.#answers.set("POST /api/applications/{app}/invitations/{userId}/resend", (_p, json) =>
      wantsLink(json) ? { inviteLink: this.link, expiresAt: "2026-12-11T08:00:00Z" } : { expiresAt: "2026-12-11T08:00:00Z" },
    );
    this.#answers.set("DELETE /api/applications/{app}/invitations/{userId}", () => ({}));
    this.#answers.set("GET /api/roles/{name}", (p) =>
      p["name"] === "orders:clerk" ? role("orders:clerk", "Clerk", true, ["orders:orders:order:view"]) : undefined,
    );
  }

  count(call: string): number {
    return this.calls.get(call) ?? 0;
  }

  /** The port the platform sections are bound to. */
  port(): AdminPlatformPort {
    return {
      enabled: true,
      application: APP,
      exchange: async (method, template, options) => {
        const call = `${method} ${template}`;
        this.calls.set(call, this.count(call) + 1);
        const failure = this.fail.get(call);
        if (failure !== undefined) return err(failure);
        if (options?.json !== undefined) this.bodies.set(call, options.json);
        const answer = this.#answers.get(call)?.(options?.pathParams ?? {}, options?.json);
        if (answer === undefined) return err(platformError("not_found", 404, "NOT_FOUND", "", "not found"));
        return ok(JSON.stringify(answer));
      },
    } as AdminPlatformPort;
  }
}

function instant(text: string) {
  const r = parseRfc3339(text);
  if (!r.ok) throw new Error(text);
  return r.value;
}

/** What the stand-in workflows module answers: runs by id, and what it was asked. */
export class FakeWorkflows {
  readonly calls = new Map<string, number>();
  /** The reasons the retry and cancel actions were given, in order. */
  readonly reasons: string[] = [];
  readonly runs = new Map<string, Record<string, unknown>>();
  /** An answer to every call that is a failure instead (by call name: `retry`, `wake`, `cancel`, `detail`, `payload`, `list`). */
  readonly fail = new Map<string, { readonly status: number; readonly code: string; readonly message: string }>();

  constructor() {
    const t = instant;
    const run = (id: string, extra: Record<string, unknown> = {}) =>
      this.runs.set(id, {
        id,
        clientId: "acme",
        workflow: "approve-expense",
        version: 1,
        state: "FAILED",
        currentState: "payout",
        correlationId: "corr_42",
        transitions: 3,
        stateAttempts: 0,
        createdAt: t("2026-12-11T09:00:00Z"),
        updatedAt: t("2026-12-11T10:00:00Z"),
        cancelRequested: false,
        purgeWhenFinished: false,
        purged: false,
        errorCode: "STEP_FAILED",
        errorMessage: "bank down",
        ...extra,
      });
    run("wfr_01TEST");
    // runs that ended or will end by a cancel: the reason is the caller's text, in cancelReason only
    const base = { errorCode: undefined, errorMessage: undefined, updatedAt: t("2026-12-18T10:00:00Z") };
    run("wfr_02CANCELLED", { ...base, state: "CANCELLED", cancelRequested: true, cancelReason: HOSTILE_REASON });
    run("wfr_03STOPPING", { ...base, state: "WAITING", cancelRequested: true, cancelReason: "No longer needed" });
    run("wfr_04NOREASON", { ...base, state: "CANCELLED", cancelRequested: true });
    // a reason left on a run that was not cancelled and is not being stopped is not shown
    run("wfr_05COMPLETED", { ...base, state: "COMPLETED", currentState: "done", cancelReason: "stale reason" });
    run("wfr_06WAITING", {
      ...base,
      state: "WAITING",
      activeWaits: [
        { token: "tok-1", stateName: "approval", waiting: true, assigneeRole: "orders:approver", createdAt: t("2026-12-18T09:00:00Z"), timeoutAt: t("2026-12-19T09:00:00Z") },
        { token: "tok-2", stateName: "approval", waiting: true, assigneePrincipal: "usr_ann", createdAt: t("2026-12-18T09:00:00Z") },
      ],
    });
    run("wfr_07PURGED", { purged: true });
    run("wfr_x<b>&y", { state: "WAITING", errorCode: undefined, errorMessage: undefined, workflow: "<i>wf</i>" });
  }

  count(call: string): number {
    return this.calls.get(call) ?? 0;
  }

  #hit(call: string) {
    this.calls.set(call, this.count(call) + 1);
    const f = this.fail.get(call);
    return f === undefined ? undefined : err(serviceError(f.status, f.code, f.message));
  }

  #answer(call: string, id: string) {
    const failed = this.#hit(call);
    if (failed !== undefined) return failed;
    const run = this.runs.get(id);
    return run === undefined ? err(serviceError(404, "WORKFLOW_NOT_FOUND", "workflow run not found")) : ok(run);
  }

  /** The port the workflows section is bound to. */
  port(): WorkflowsAdminPort {
    const port = {
      list: async () => this.#hit("list") ?? ok({ items: [...this.runs.values()].filter((r) => r["id"] === "wfr_01TEST" || String(r["id"]).includes("<")) }),
      definitions: () => [],
      detail: async (_ctx: unknown, id: string) => {
        const failed = this.#hit("detail");
        if (failed !== undefined) return failed;
        const run = this.runs.get(id);
        if (run === undefined) return ok(undefined);
        const transitions =
          id === "wfr_01TEST"
            ? [
                {
                  seq: 1,
                  stateName: "payout",
                  stateKind: "EXTERNAL",
                  outcome: "FAILED",
                  attempts: 3,
                  durationMs: 420,
                  startedAt: instant("2026-12-11T09:30:00Z"),
                  finishedAt: instant("2026-12-11T09:31:00Z"),
                },
              ]
            : [];
        return ok({
          run,
          transitions,
          ...(id === "wfr_01TEST" ? { mermaid: "stateDiagram-v2\n    [*] --> payout\n    payout --> [*]\n" } : {}),
        });
      },
      payload: async (_ctx: unknown, id: string) => {
        const failed = this.#hit("payload");
        if (failed !== undefined) return failed;
        if (id === "wfr_07PURGED") return ok({ runId: id, purged: true });
        return this.runs.has(id) ? ok({ runId: id, purged: false, input: { amount: 500 }, output: [1, "two"], pinnedFlags: null }) : ok(undefined);
      },
      operatorRetry: async (_ctx: unknown, id: string, reason: string) => {
        this.reasons.push(`retry:${reason}`);
        return this.#answer("retry", id);
      },
      operatorCancel: async (_ctx: unknown, id: string, reason: string) => {
        this.reasons.push(`cancel:${reason}`);
        return this.#answer("cancel", id);
      },
      operatorWake: async (_ctx: unknown, id: string) => this.#answer("wake", id),
      operatorSignal: async (_ctx: unknown, id: string) => this.#answer("signal", id),
    };
    return port as unknown as WorkflowsAdminPort;
  }
}

/** A cancel reason with markup in it: it must come out as text. */
export const HOSTILE_REASON = `Duplicate of <b>wfr_01TEST</b> & "safe" to stop`;

/** A caller is `x-caller`, JSON of {@link Caller}; no header, no Context. */
export interface Caller {
  readonly tier?: string;
  readonly permissions: readonly string[];
}

/** Every permission of the admin area. */
export const everything: Caller = { permissions: [`${APP}:admin:*:*`] };

export function contextOf(c: Caller, correlation: CorrelationId = CorrelationId.of("corr-1")): Context {
  const ctx = createContext({
    client: ClientId.of("acme"),
    correlation,
    principal: { id: PrincipalId.of("usr_ann"), kind: "user", permissions: c.permissions as readonly Permission[] },
  });
  return c.tier === undefined ? ctx : ({ ...ctx, tier: c.tier } as Context);
}

const resolver: ContextResolver = {
  async resolve(request, correlation) {
    const raw = request.headers.get("x-caller");
    return raw === null ? err(serviceError(401, "UNAUTHENTICATED", "sign in")) : ok(contextOf(JSON.parse(raw) as Caller, correlation));
  },
};

export interface RigOptions {
  /** The stand-in operations are not given to the server (nor to the pages). */
  readonly unbound?: boolean;
  /** Options of `AdminPages.create` beyond the operations and the shell. */
  readonly pages?: Omit<AdminPagesOptions, "operations" | "shell">;
  /** Builds the pages without the application's shell. */
  readonly noShell?: boolean;
  /** Answers an operation by its id with these results instead of running it (a failure the stand-in platform cannot make). */
  readonly replace?: Readonly<Record<string, (input: CallInput) => OperationResult>>;
}

export interface Rig {
  readonly platform: Platform;
  readonly workflows: FakeWorkflows;
  readonly admin: Admin;
  readonly ui: Ui;
  readonly pages: AdminPages;
  readonly operations: readonly BoundOperation[];
  call(c: Call): Promise<Answer>;
  get(target: string, caller?: Caller): Promise<Answer>;
}

export interface Call {
  readonly method?: string;
  readonly target: string;
  /** Absent: not signed in. */
  readonly caller?: Caller | undefined;
  readonly datastar?: boolean;
  readonly lang?: string;
  /** A form post: a urlencoded body as it is, or the fields, each name with its values. */
  readonly form?: string | Readonly<Record<string, string | readonly string[]>>;
}

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
}

const SHELL_PROPS: AppShellProps = {
  logoHref: "/orders",
  version: "1",
  profileHref: "/profile",
  signOutAction: "/auth/logout",
  nav: [{ label: "Orders", items: [{ label: "All orders", href: "/orders", icon: "list" }] }],
  user: { name: "Ann Smith", email: "ann@example.com", initials: "AS" },
};

/** The admin sections an application of this test has: the framework's own, the platform's two, its own page and an operators-only one. */
export function declareSections(): {
  readonly admin: Admin;
  readonly platformParts: readonly ReturnType<typeof eventTypesAdmin>[];
  readonly workflowsPart: ReturnType<typeof workflowsAdmin>;
} {
  const code = must(ApplicationCode.parse(APP));
  const workflowsPart = workflowsAdmin(code);
  const parts = [eventTypesAdmin(code), rolesAdmin(code), usersAdmin(code), activityAdmin(code)];
  const own: AdminSection[] = [
    adminSection({ id: "orders", title: "Orders", path: "/admin/orders", permission: perm("orders", "view"), icon: "i-lucide-list" }),
    adminSection({
      id: "ops",
      title: "Operations",
      path: "/admin/ops",
      permission: perm("ops", "view"),
      icon: "i-lucide-not-in-the-sprite",
      operatorsOnly: true,
    }),
  ];
  const admin = declareAdmin({ application: code, config: true, sections: [...parts.map((p) => p.section), workflowsPart.section, ...own] });
  return { admin, platformParts: parts, workflowsPart };
}

/** Builds the application: the admin registry over the stand-in platform, the UI module, the pages and a page of its own. */
export async function newRig(o: RigOptions = {}): Promise<Rig> {
  const platform = new Platform();
  const workflows = new FakeWorkflows();
  const clock = FakeClock.atIso("2026-12-04T12:00:00.000Z");
  const logger = memoryLogger(clock);
  const missing = async () => err("not-found" as const);
  const declaring = App.declare({
    name: APP,
    clock,
    logger,
    env: { get: (k) => ({ APP_ENV: "test" })[k] },
    fs: { readText: missing, readBytes: missing, listFiles: missing, exists: async () => false } as never,
  });
  declaring.module({
    id: "demo",
    declare(d) {
      d.setting(Setting.string("app.greeting", "The greeting shown on the home page").default("hello"));
    },
  });
  const boot = must(await declaring.configure()).boot;
  const { admin, platformParts, workflowsPart } = declareSections();
  const own = must(admin.build(boot));
  const bound = [
    ...own,
    ...platformParts.flatMap((p) => must(p.bind(platform.port(), boot.logger))),
    ...workflowsPart.bind(workflows.port(), boot.logger),
  ];
  const replace = o.replace ?? {};
  const operations = (o.unbound === true ? own : bound).map((b): BoundOperation => {
    const fake = Object.hasOwn(replace, b.operation.id) ? replace[b.operation.id] : undefined;
    return fake === undefined ? b : { ...b, call: async (input) => fake(input) };
  });

  const shell = o.noShell === true ? undefined : appShell(() => SHELL_PROPS);
  const ui = must(
    buildUi("test", logger, {
      look: kitLook,
      views: {
        ...(shell !== undefined ? { shell } : {}),
        locales: { resolver: new LocaleResolver({ supported: ["en", "af"] }) },
      },
    }),
  );
  const pages = must(AdminPages.create(ui, admin, { operations, ...(shell !== undefined ? { shell } : {}), backTo: "/orders", ...o.pages }));
  const ownRoutes: Route[] = [
    route({
      method: "GET",
      path: "/admin/orders",
      module: "orders",
      auth: { context: true },
      handler: (req, c) => pages.page(req, c.ctx, "orders", "Orders", h("p", { id: "own-orders" }, "The demo's own admin page.")),
    }),
  ];
  const served = must(serveOperations(admin.operations, bound));
  const app = must(compileApp({ routes: [...ui.routes(), ...served, ...pages.routes(), ...ownRoutes], resolver }));
  const client = new TestClient(app);
  const rig: Rig = {
    platform,
    workflows,
    admin,
    ui,
    pages,
    operations,
    async call(c) {
      const headers: Record<string, string> = {};
      if (c.caller !== undefined) headers["x-caller"] = JSON.stringify(c.caller);
      if (c.datastar === true) headers["Datastar-Request"] = "true";
      if (c.lang !== undefined) headers["Accept-Language"] = c.lang;
      let body: string | undefined;
      if (c.form !== undefined) {
        headers["Content-Type"] = "application/x-www-form-urlencoded";
        if (typeof c.form === "string") body = c.form;
        else {
          const fields = new URLSearchParams();
          for (const [name, value] of Object.entries(c.form)) for (const x of typeof value === "string" ? [value] : value) fields.append(name, x);
          body = fields.toString();
        }
      }
      const res = await client.send({ method: (c.method ?? "GET") as "GET", path: c.target, headers, ...(body !== undefined ? { body } : {}) });
      return { status: res.status, headers: res.headers, body: await res.text() };
    },
    get: (target, caller = everything) => rig.call({ target, caller }),
  };
  return rig;
}
