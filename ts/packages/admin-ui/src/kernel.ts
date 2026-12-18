import type { Context } from "@seroni/core";
import type { AdminSection } from "@seroni/admin";
import type { Flash, Html, Patches, RenderContext } from "@seroni/views";
import type { Crumb } from "@seroni/kit";
import type { ListQuery } from "./lists.ts";
import type { Reader } from "./wire.ts";

/** The ids of the standard sections, which this package has (or will have) pages for. */
export const ABOUT = "about";
export const CONFIG = "config";
export const EVENT_TYPES = "event-types";
export const ROLES = "roles";
export const USERS = "users";
export const ACTIVITY = "activity";
export const WORKFLOWS = "workflows";

/** Every standard section id: the ids `without` may name and the ones whose title the catalogs hold. */
export const STANDARD_IDS: readonly string[] = [ABOUT, CONFIG, EVENT_TYPES, ROLES, USERS, ACTIVITY, WORKFLOWS];

/** The sprite icons of the standard sections' navigation entries. */
export const STANDARD_ICONS: ReadonlyMap<string, string> = new Map([
  [ABOUT, "info"],
  [CONFIG, "settings"],
  [EVENT_TYPES, "zap"],
  [ROLES, "key-round"],
  [USERS, "users"],
  [ACTIVITY, "history"],
  [WORKFLOWS, "git-branch"],
]);

/** The admin area's path; every section's path is it or under it (admin contract section 2). */
export const BASE = "/admin";

/** The path of a standard section's page. */
export function sectionPath(sectionId: string): string {
  return `${BASE}/${sectionId}`;
}

/** The text of a catalog key in the request's locale. */
export type Translate = (key: string, args?: Parameters<RenderContext["messages"]["t"]>[1]) => string;

/** How an operation refused or failed, as a page shows it (admin-ui contract section 3.4). */
export class AdminFailure {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  /** Field name to message; a map, because the names come from the wire. */
  readonly details: ReadonlyMap<string, string>;

  constructor(status: number, code: string, message: string, details: ReadonlyMap<string, string> = new Map()) {
    this.status = status;
    this.code = code;
    this.message = message;
    this.details = details;
  }
}

/** An operation's answer: the value read from it (its zero value when it failed) and the failure, if any. */
export interface Decoded<T> {
  readonly value: T;
  readonly failure: AdminFailure | undefined;
}

/** One request on a section's route: the request's `Context`, the render context (its locale) and the section. */
export interface Viewer {
  readonly req: Request;
  readonly ctx: Context;
  readonly cx: RenderContext;
  readonly section: AdminSection;
  /** The viewer's text for a catalog key. */
  readonly t: Translate;
}

/** What a section's page handlers use of the pages (implemented by `AdminPages`). */
export interface Kernel {
  /** The rows of a list page. */
  readonly size: number;
  /** Calls the operation `opId` in process as the viewer and reads its answer with `read`. */
  call<T>(v: Viewer, opId: string, read: (r: Reader) => T, input?: CallArgs): Promise<Decoded<T>>;
  /** Whether the viewer holds the permission of the operation (an action's control is shown only then). */
  can(ctx: Context, opId: string): boolean;
  /** The query of a list operation: the page size, the cursor and the named filters. */
  operationQuery(q: ListQuery, ...names: readonly string[]): Record<string, string>;
  /** A page of a section: the breadcrumbs (Admin, the section, then `extra`) and the content, in the admin shell. */
  render(v: Viewer, title: string, extra: readonly Crumb[], content: Html, opts?: RenderOptions): Promise<Response>;
  /** A list page: the document, or for Datastar the page's patch with the address bar set to the list's own address. */
  list(v: Viewer, title: string, content: Html, opts?: RenderOptions): Promise<Response>;
  /** A record's route: for Datastar the drawer's content patched into the page's drawer, else a page of its own. */
  record(
    v: Viewer,
    id: string,
    title: string,
    failure: AdminFailure | undefined,
    drawer: Html,
    page: Html,
    opts?: RenderOptions,
  ): Promise<Response>;
  /** A Datastar answer: the patches `build` writes. */
  stream(v: Viewer, build: (p: Patches) => void, opts?: { readonly noStore?: boolean }): Promise<Response>;
  /** The refusal page (403; for Datastar an error flash) of a viewer who may not do what they asked. */
  refuse(v: Viewer): Promise<Response>;
  /** Whether a page of this package answers for the standard section. */
  serves(sectionId: string): boolean;
  /** The URL of one of the UI module's assets, by name. */
  assetUrl(name: string): string;
  /** The answer to a native post that succeeded: 303 to a local path (a Datastar request: a redirect patch). */
  seeOther(v: Viewer, path: string): Promise<Response>;
  /** A section's navigation title. */
  title(v: Viewer): string;
}

/** The arguments of an operation call. */
export interface CallArgs {
  readonly path?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

/** Options of {@link Kernel.render}. */
export interface RenderOptions {
  readonly status?: number;
  /** A credential is on the page: `Cache-Control: no-store`. */
  readonly noStore?: boolean;
  /** The page's island scripts, by asset name. */
  readonly scripts?: readonly string[];
  /** Flash messages that come with the page. */
  readonly flashes?: readonly Flash[];
}

/** A section's route handler, for a viewer the gate let through. */
export type PageHandler = (k: Kernel, v: Viewer, params: PathParams) => Promise<Response> | Response;

/** The path values of a request, by the names the route declares. */
export interface PathParams {
  /** The value of the route's path parameter; `""` for a route without one. */
  readonly value: string;
}

/** One route of a section's page. */
export interface PageRoute {
  readonly method: "GET" | "POST";
  /** The route's path, with at most one `{id}` or `{name}` parameter. */
  readonly path: string;
  /** The name of the path parameter, when the path has one. */
  readonly param?: "id" | "name";
  /** A native form post (`acceptForms`). */
  readonly form?: boolean;
  readonly handler: PageHandler;
}

/** A standard section's page: where a part of this package registers its section (see `sections.ts`). */
export interface SectionPage {
  readonly id: string;
  /** The operations the page needs; the registry's section must serve each, and the server must bind each. */
  readonly required: readonly string[];
  readonly routes: readonly PageRoute[];
}
