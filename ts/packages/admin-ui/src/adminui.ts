/**
 * The admin area of a server-rendered service (admin-ui contract): the shell and the pages of the framework's admin
 * sections, rendered with the kit and Datastar over the sections' typed operations, which each page calls in process
 * with the request's `Context`. The operations keep every rule (their permission check, the platform modules'
 * confinement, their error mapping); the pages add no second path to the data.
 *
 * ```ts
 * const built = ui.build(boot, { views: { shell: appShell((req, ctx) => ({ ... })) } }); // appShell of @seroni/kit
 * const pages = AdminPages.create(built.value, admin, { operations: bound, backTo: "/orders" });
 * http.build(boot, { routes: [...built.value.routes(), ...served, ...pages.value.routes(), ...own] });
 * ```
 */
import { visibleTo, MAX_LIMIT, type Admin, type AdminSection } from "@seroni/admin";
import { err, hasPermission, ok, permission, type Context, type Result } from "@seroni/core";
import { route, type Route } from "@seroni/http";
import type { AppShellProps, Crumb, NavGroup, NavItem } from "@seroni/kit";
import { isPlatformOperator, type BoundOperation } from "@seroni/openapi";
import { Obj, Str } from "@seroni/schema";
import type { Ui } from "@seroni/ui";
import { isDatastar, isLocalPath, type Html, type Patches } from "@seroni/views";
import { adminPage, failureAlert, refusedPage } from "./components.ts";
import { DRAWER_ID, DRAWER_SIGNAL } from "./ids.ts";
import {
  ABOUT,
  AdminFailure,
  BASE,
  STANDARD_ICONS,
  STANDARD_IDS,
  sectionPath,
  type CallArgs,
  type Decoded,
  type Kernel,
  type PageRoute,
  type RenderOptions,
  type SectionPage,
  type Viewer,
} from "./kernel.ts";
import { cleanUri, type ListQuery } from "./lists.ts";
import { SECTION_PAGES } from "./sections.ts";
import { Reader, readBody } from "./wire.ts";

/** The rows of a list page unless `pageSize` says otherwise. */
export const DEFAULT_PAGE_SIZE = 25;

/** The module name of the pages' routes. */
export const ADMIN_UI_MODULE = "admin-ui";

/** Bounds an operation's answer kept in memory (a page of 200 events with their payloads stays far below it). */
const MAX_RESPONSE_BYTES = 8 << 20;

/** The 5xx answers whose message is written to be shown (admin contract section 11 rule 3; platform-config contract section 4). */
const PLATFORM_CODES: readonly string[] = ["PLATFORM_ERROR", "PLATFORM_UNAVAILABLE", "PLATFORM_FORBIDDEN", "PLATFORM_NOT_CONFIGURED"];

/** The options of {@link AdminPages.create}. */
export interface AdminPagesOptions {
  /** The operations the server binds: the admin build's and each section's `bind()`; the pages find each operation they need by its id. */
  readonly operations: readonly BoundOperation[];
  /** The link out of the admin area, "Back to the application": a local path, default `/`. */
  readonly backTo?: string;
  /** The rows of a list page: default 25, clamped to 1 to 200 as the operations clamp. */
  readonly pageSize?: number;
  /** Standard sections whose page the application serves itself: no route is mounted for them, and the section stays in the navigation. */
  readonly without?: readonly string[];
}

/** The admin area's pages, from {@link AdminPages.create}. */
export class AdminPages implements Kernel {
  readonly size: number;
  readonly #ui: Ui;
  readonly #back: string;
  readonly #sections: readonly AdminSection[];
  readonly #ops: ReadonlyMap<string, BoundOperation>;
  readonly #declared: ReadonlyMap<string, AdminOp>;
  readonly #served: ReadonlyMap<string, SectionPage>;

  private constructor(parts: {
    ui: Ui;
    back: string;
    size: number;
    sections: readonly AdminSection[];
    ops: ReadonlyMap<string, BoundOperation>;
    declared: ReadonlyMap<string, AdminOp>;
    served: ReadonlyMap<string, SectionPage>;
  }) {
    this.#ui = parts.ui;
    this.#back = parts.back;
    this.size = parts.size;
    this.#sections = parts.sections;
    this.#ops = parts.ops;
    this.#declared = parts.declared;
    this.#served = parts.served;
  }

  /**
   * Builds the pages over the UI module and the admin registry. Call it in the build function, after every package
   * declared its sections. It fails on a back path that is not local, an id given to `without` that is not a standard
   * section, and a standard section that lacks an operation its page needs: one the section does not serve, or one
   * the server does not bind (a section registered under a standard id must be the framework's).
   */
  static create(ui: Ui | undefined, admin: Admin | undefined, opts: AdminPagesOptions): Result<AdminPages, string> {
    if (ui === undefined || admin === undefined) return err("admin-ui: AdminPages.create needs the UI module and the admin registry");
    const back = opts.backTo ?? "/";
    if (!isLocalPath(back)) return err(`admin-ui: the back path ${JSON.stringify(back)} is not a local path`);
    const without = opts.without ?? [];
    for (const w of without) {
      if (!STANDARD_IDS.includes(w)) return err(`admin-ui: without(${JSON.stringify(w)}): not a standard section (${STANDARD_IDS.join(", ")})`);
    }
    const ops = new Map<string, BoundOperation>();
    for (const b of opts.operations) if (b.operation.id !== "") ops.set(b.operation.id, b);
    const declared = new Map<string, AdminOp>();
    for (const s of admin.sections) {
      for (const op of s.operations) {
        if (op.id !== "") declared.set(op.id, { permission: op.permission, operatorsOnly: op.operatorsOnly });
      }
    }
    const served = new Map<string, SectionPage>();
    const problems: string[] = [];
    for (const s of admin.sections) {
      const page = SECTION_PAGES.find((p) => p.id === s.id);
      if (page === undefined || without.includes(s.id)) continue;
      if (s.path !== sectionPath(s.id)) problems.push(`section '${s.id}' has the path ${s.path}, but its page is at ${sectionPath(s.id)}`);
      for (const opId of page.required) {
        if (!s.operations.some((op) => op.id === opId)) problems.push(`section '${s.id}' does not serve ${opId}`);
        else if (!ops.has(opId)) problems.push(`section '${s.id}': ${opId} is declared but not bound: give its module's bound operations to the pages`);
      }
      served.set(s.id, page);
    }
    if (problems.length > 0) return err(`admin-ui: ${problems.join("; ")}`);
    return ok(
      new AdminPages({
        ui,
        back,
        size: Math.max(1, Math.min(MAX_LIMIT, Math.trunc(opts.pageSize ?? DEFAULT_PAGE_SIZE))),
        sections: admin.sections,
        ops,
        declared,
        served,
      }),
    );
  }

  /** Whether a page of this package answers for the section. */
  serves(sectionId: string): boolean {
    return this.#served.has(sectionId);
  }

  /** The pages' route table: `GET /admin` and each served section's routes. Pass it among the server's routes, in the server that also serves the admin operations. */
  routes(): readonly Route[] {
    const out: Route[] = [
      route({
        method: "GET",
        path: BASE,
        module: ADMIN_UI_MODULE,
        auth: { context: true },
        handler: (req, c) => this.#index(req, c.ctx),
      }),
    ];
    for (const page of this.#served.values()) for (const r of page.routes) out.push(this.#route(page, r));
    return out;
  }

  #route(page: SectionPage, r: PageRoute): Route {
    const name = r.param;
    const run = async (req: Request, ctx: Context, value: string): Promise<Response> => {
      const section = this.#visible(ctx, page.id);
      if (section === undefined) return this.#refuse(req, ctx);
      return r.handler(this, this.#viewer(req, ctx, section), { value });
    };
    if (name === undefined) {
      return route({
        method: r.method,
        path: r.path,
        module: ADMIN_UI_MODULE,
        auth: { context: true },
        ...(r.form === true ? { acceptForms: true } : {}),
        handler: (req, c) => run(req, c.ctx, ""),
      });
    }
    return route({
      method: r.method,
      path: r.path,
      module: ADMIN_UI_MODULE,
      auth: { context: true },
      params: Obj({ [name]: Str() }),
      ...(r.form === true ? { acceptForms: true } : {}),
      handler: (req, c) => run(req, c.ctx, (c.params as Readonly<Record<string, string>>)[name] ?? ""),
    });
  }

  #viewer(req: Request, ctx: Context, section: AdminSection): Viewer {
    const cx = this.#ui.views.context(req);
    return { req, ctx, cx, section, t: (key, args) => cx.messages.t(key, args) };
  }

  /** The section with this id when the viewer may use it (admin contract section 3, layer 2). */
  #visible(ctx: Context, sectionId: string): AdminSection | undefined {
    return visibleTo(this.#sections, ctx).find((s) => s.id === sectionId);
  }

  can(ctx: Context, opId: string): boolean {
    const op = this.#declared.get(opId);
    if (op === undefined) return false;
    if (op.operatorsOnly && !isPlatformOperator(ctx)) return false;
    return op.permission !== undefined && hasPermission(ctx, permission(op.permission));
  }

  /** `GET /admin`: sends the viewer to the first section they may use, `about` first. */
  async #index(req: Request, ctx: Context): Promise<Response> {
    const visible = visibleTo(this.#sections, ctx);
    const first = visible[0];
    if (first === undefined) return this.#refuse(req, ctx);
    const target = (visible.find((s) => s.id === ABOUT) ?? first).path;
    if (isDatastar(req)) return this.#ui.views.stream(req, (p) => p.redirect(target));
    return new Response(null, { status: 303, headers: { Location: target } });
  }

  /**
   * Answers a viewer who may not use what they asked for: 403 with a page that says so (a Datastar request: an error
   * flash), in the admin shell with what the viewer may use.
   */
  async #refuse(req: Request, ctx: Context): Promise<Response> {
    const t = this.#viewerless(req);
    if (isDatastar(req)) return this.#ui.views.stream(req, (p) => p.flash("error", t("admin.refused.title"), t("admin.refused.detail")));
    return this.#ui.views.page(req, t("admin.refused.title"), refusedPage(t), { ctx, status: 403, shellEdit: this.#shellEdit(req, ctx) });
  }

  #viewerless(req: Request): Viewer["t"] {
    const cx = this.#ui.views.context(req);
    return (key, args) => cx.messages.t(key, args);
  }

  /**
   * Renders a page of one of the application's own admin sections in the admin shell, with the breadcrumbs "Admin" and
   * the section. The viewer must be able to use the section (its permission, and a platform operator for an
   * operators-only section); anyone else gets the refusal (403).
   */
  async page(req: Request, ctx: Context, sectionId: string, title: string, content: Html, opts: RenderOptions = {}): Promise<Response> {
    const section = this.#visible(ctx, sectionId);
    if (section === undefined) return this.#refuse(req, ctx);
    return this.render(this.#viewer(req, ctx, section), title, [], content, opts);
  }

  async render(v: Viewer, title: string, extra: readonly Crumb[], content: Html, opts: RenderOptions = {}): Promise<Response> {
    const section: Crumb = { label: this.title(v), href: v.section.path };
    const tail = [...extra];
    const last = tail.at(-1);
    let crumbs: Crumb[];
    if (last !== undefined) {
      tail[tail.length - 1] = { label: last.label }; // the last crumb is the page itself
      crumbs = [{ label: v.t("admin.title"), href: BASE }, section, ...tail];
    } else {
      crumbs = [{ label: v.t("admin.title"), href: BASE }, { label: section.label }];
    }
    return this.#ui.views.page(v.req, title, adminPage(crumbs, content), {
      ctx: v.ctx,
      shellEdit: this.#shellEdit(v.req, v.ctx),
      ...(opts.status !== undefined ? { status: opts.status } : {}),
      ...(opts.noStore === true ? { noStore: true } : {}),
      ...(opts.scripts !== undefined ? { scripts: opts.scripts } : {}),
      ...(opts.flashes !== undefined ? { flashes: opts.flashes } : {}),
    });
  }

  async seeOther(v: Viewer, path: string): Promise<Response> {
    const res = await this.#ui.views.seeOther(v.req, path, undefined, { ctx: v.ctx });
    // a defect of the page that built the path, not of the request: the framework answers 500 and logs this
    if (!res.ok) throw new Error(`admin-ui: ${res.error}`);
    return res.value;
  }

  async list(v: Viewer, title: string, content: Html, opts: RenderOptions = {}): Promise<Response> {
    if (!isDatastar(v.req)) return this.render(v, title, [], content, opts);
    const crumbs: Crumb[] = [{ label: v.t("admin.title"), href: BASE }, { label: this.title(v) }];
    return this.#ui.views.stream(
      v.req,
      (p) => {
        p.page(adminPage(crumbs, content));
        p.replaceUrl(cleanUri(v.req));
      },
      { ctx: v.ctx },
    );
  }

  async record(
    v: Viewer,
    recordId: string,
    title: string,
    failure: AdminFailure | undefined,
    drawer: Html,
    page: Html,
    opts: RenderOptions = {},
  ): Promise<Response> {
    if (isDatastar(v.req)) {
      return this.#ui.views.stream(
        v.req,
        (p) => {
          if (failure !== undefined) {
            p.signals({ [DRAWER_SIGNAL]: "" });
            p.flash("error", v.t("admin.failure.title"), failure.message);
            return;
          }
          p.signals({ [DRAWER_SIGNAL]: recordId });
          p.inner(`#${DRAWER_ID}`, drawer);
        },
        { ctx: v.ctx },
      );
    }
    if (failure !== undefined) return this.render(v, title, [{ label: title }], failureAlert(v.t, failure), { ...opts, status: failure.status });
    return this.render(v, title, [{ label: title }], page, opts);
  }

  async stream(v: Viewer, build: (p: Patches) => void, opts: { readonly noStore?: boolean } = {}): Promise<Response> {
    return this.#ui.views.stream(v.req, build, { ctx: v.ctx, ...(opts.noStore === true ? { noStore: true } : {}) });
  }

  refuse(v: Viewer): Promise<Response> {
    return this.#refuse(v.req, v.ctx);
  }

  assetUrl(name: string): string {
    return this.#ui.assets.url(name);
  }

  /** A section's navigation title: the catalog's for a standard section, the registered one for any other. */
  title(v: Viewer): string {
    return this.#titleOf(v.t, v.section);
  }

  #titleOf(t: Viewer["t"], s: AdminSection): string {
    return STANDARD_IDS.includes(s.id) ? t(`admin.section.${s.id}.title`) : s.title;
  }

  /** A section's icon in the sprite: the standard section's own, else the registered Lucide name when the sprite has it, else `layout-grid`. */
  #iconOf(s: AdminSection): string {
    const own = STANDARD_ICONS.get(s.id);
    if (own !== undefined) return own;
    const name = (s.icon ?? "").replace(/^i-lucide-/, "");
    return name !== "" && this.#ui.assets.hasIcon(name) ? name : "layout-grid";
  }

  /**
   * The admin area's navigation for the request (admin-ui contract section 4): a section (the kit's labelled group,
   * with the settings icon) with each page the viewer may use, in registration order, the one the request is in
   * marked current, and a last group with the link back to the application. The admin pages put it in the shell
   * themselves through the page option `shellEdit` of the kit's `appShell`; an application with a shell of its own puts it there.
   */
  navigation(req: Request, ctx: Context): readonly NavGroup[] {
    const t = this.#viewerless(req);
    const current = new URL(req.url).pathname;
    const items: NavItem[] = visibleTo(this.#sections, ctx).map((s) => ({
      label: this.#titleOf(t, s),
      href: s.path,
      icon: this.#iconOf(s),
      current: current === s.path || current.startsWith(`${s.path}/`),
    }));
    return [
      { label: t("admin.title"), icon: "settings", items },
      { items: [{ label: t("admin.back"), href: this.#back, icon: "arrow-left" }] },
    ];
  }

  /** The page's edit of the shell (server-rendered-ui section 19, Go `shellEdit`): the admin navigation replaces the application's. */
  #shellEdit(req: Request, ctx: Context): (p: AppShellProps) => AppShellProps {
    return (p) => ({ ...p, nav: this.navigation(req, ctx) });
  }

  operationQuery(q: ListQuery, ...names: readonly string[]): Record<string, string> {
    const out: Record<string, string> = { limit: String(this.size) };
    if (q.after !== "") out["after"] = q.after;
    for (const n of names) {
      const val = q.get(n);
      if (val !== "") out[n] = val;
    }
    return out;
  }

  async call<T>(v: Viewer, opId: string, read: (r: Reader) => T, args: CallArgs = {}): Promise<Decoded<T>> {
    const op = this.#ops.get(opId);
    if (op === undefined) {
      // a wiring defect: the framework answers 500 and logs this
      throw new Error(`admin-ui: the operation ${opId} is not bound: give its module's bound operations to AdminPages.create`);
    }
    const res = await op.call({
      context: v.ctx,
      request: v.req,
      maxResponseBytes: MAX_RESPONSE_BYTES,
      ...(args.path !== undefined ? { path: args.path } : {}),
      ...(args.query !== undefined ? { query: args.query } : {}),
      ...(args.body !== undefined ? { body: args.body } : {}),
    });
    if (res.status >= 200 && res.status < 300 && !res.tooLarge) {
      const value = readBody(res.body, read);
      if (value !== undefined) return { value, failure: undefined };
    }
    return { value: read(new Reader({})), failure: failureOf(v.t, res) };
  }
}

interface AdminOp {
  readonly permission: string | undefined;
  readonly operatorsOnly: boolean;
}

/** How an answer that was not a success is shown (admin-ui contract section 3.4). */
function failureOf(t: Viewer["t"], res: { readonly status: number; readonly body: string }): AdminFailure {
  const env = readBody(res.body, (r) => ({ error: r.str("error"), message: r.str("message"), details: r.stringMap("details") })) ?? {
    error: "",
    message: "",
    details: new Map<string, string>(),
  };
  const shown = (res.status >= 400 && res.status < 500) || PLATFORM_CODES.includes(env.error);
  if (!shown || env.message === "") return new AdminFailure(Math.max(res.status, 500), env.error, t("admin.failure.generic"));
  return new AdminFailure(res.status, env.error, env.message, env.details);
}
