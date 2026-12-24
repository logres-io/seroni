import { createHash } from "node:crypto";
import { err, ok, type Context, type Result } from "@seroni/core";
import { route, type Route } from "@seroni/http";
import { kitBundle, type Bundle, type LocaleResolver } from "@seroni/i18n";
import { checkThemeFile, clientThemeProblem, tokenValuesCss, tokenValuesEmpty, type Brand, type ClientTheme } from "@seroni/theme";
import type { Assets } from "./assets.ts";
import { pagePolicy, policyForScripts, type PagePolicyOptions } from "./csp.ts";
import {
  closeDialogEvent,
  datastarAnswer,
  datastarLive,
  focusEvent,
  isDatastar,
  patchElementsEvent,
  patchSignalsEvent,
  PING_EVENT,
  redirectEvent,
  replaceUrlEvent,
  type DatastarSink,
  type PatchOptions,
} from "./ds.ts";
import { fragment, h, raw, render, RenderContext, type Html } from "./html.ts";
import type { Flash, FlashKind, Look } from "./look.ts";
import { isLocalPath } from "./markup.ts";

/** The id of the element that wraps a page's content. */
export const PAGE_ID = "fw-page";
/** The id of the flash stack. */
export const FLASH_STACK_ID = "flash-stack";
/** The cookie that carries a flash key across a redirect (contract section 9). */
export const FLASH_COOKIE = "fw_flash";
/** The query parameter the session-expired listener sends the current path in. */
export const DEFAULT_LOGIN_PARAM = "returnTo";

const FLASH_KEY = /^[a-z0-9-]{1,64}$/;
const FLASH_MAX_AGE = 60;
const LOGIN_PATH = /^\/[A-Za-z0-9/_-]*$/;
const LOGIN_PARAM = /^[A-Za-z][A-Za-z0-9_]*$/;
const CLIENT_THEME_FILE = "client/theme.css";

/**
 * A page's edit of the shell's props (section 19): a function from the props a props-based shell (the kit's
 * `appShell`) built for the request to the props the document renders. Typed loosely here, because the props are
 * the kit's; the kit's shell applies it as `(p: AppShellProps) => AppShellProps`.
 */
export type ShellEdit = (props: never) => unknown;

/** What the document gives its shell besides the request: the client's brand and the page's edit. */
export interface ShellPage {
  /** The brand of the request's client theme (section 18 rule 11), when it has one. */
  readonly brand?: Brand | undefined;
  /** The page's edit of the shell's props ({@link PageOptions.shellEdit}). */
  readonly edit?: ShellEdit | undefined;
}

/**
 * An application's shell around the flash stack and the page, for a request; `undefined` for none. The kit's
 * `appShell(propsFor)` is one (Go `WithShell`: it fills the theme, the client's brand and the navigation's state
 * and applies a page's edit); a function of the application's own that ignores `page` is Go's
 * `WithShellComponent`.
 */
export type ShellComponent = (req: Request, ctx: Context | undefined, page: ShellPage) => ((children: Html) => Html) | undefined;

export interface ViewsOptions {
  /** The component kit the documents are rendered with (`kitLook` of `@seroni/kit`, or an application's copy). */
  readonly look: Look;
  /** Appended to every page's title. */
  readonly titleSuffix?: string;
  /** The application's shell component (section 5 rule 7). */
  readonly shell?: ShellComponent;
  /** Further stylesheets, by asset name, after the look's own and the theme, in order, once each. */
  readonly stylesheets?: readonly string[];
  /** The application's theme (section 18 rule 8): a CSS asset that passes the theme check, linked after the look's. */
  readonly theme?: string;
  /** Each client's override of token values and logo (section 18 rules 9 to 12). */
  readonly clientTheme?: {
    /** The client's theme, found from the request's own Context, never from the URL. */
    readonly source: (req: Request, ctx: Context | undefined) => Promise<ClientTheme>;
    /** Told of a failing source or a refused theme: the page shows the application's theme. Log without the values. */
    readonly report?: (req: Request, error: Error) => void;
  };
  /** Where a Datastar fetch answered 401 sends the person, with the current path in `param` (default `returnTo`). */
  readonly login?: { readonly path: string; readonly param?: string };
  /** Script hashes and extra image and connect sources of the page policy. */
  readonly pagePolicy?: PagePolicyOptions;
  /** Island scripts every document loads, after Datastar and before the page's own. */
  readonly documentScripts?: readonly string[];
  /** The flash messages, by key, that `seeOther` and `setFlash` may name. */
  readonly flashes?: Readonly<Record<string, Flash>>;
  /** Leave `Secure` off the flash cookie on plain http: for `local` and `test` only. */
  readonly plainHttpCookies?: boolean;
  /** Resolve each request's locale; without it every document is English with the kit's words. */
  readonly locales?: { readonly resolver: LocaleResolver; readonly bundle?: Bundle };
}

export interface PageOptions {
  /** The request's Context, for the client theme's source. */
  readonly ctx?: Context;
  /** The document's status: 200, or 422 for a re-rendered form. */
  readonly status?: number;
  /** Flash messages that come with this page. */
  readonly flashes?: readonly Flash[];
  /** The page's island scripts, by asset name. */
  readonly scripts?: readonly string[];
  /** The answer carries a credential shown once: `Cache-Control: no-store` (section 20). */
  readonly noStore?: boolean;
  /** Edits the shell's props for this page (section 19); a shell that is not props-based ignores it. */
  readonly shellEdit?: ShellEdit;
}

export interface StreamOptions {
  readonly ctx?: Context;
  readonly noStore?: boolean;
}

/** The answer helpers of a Datastar answer (contract section 6 rule 2): each writes one event. */
export class Patches {
  readonly #sink: DatastarSink;
  readonly #cx: RenderContext;
  readonly #look: Look;

  constructor(sink: DatastarSink, cx: RenderContext, look: Look) {
    this.#sink = sink;
    this.#cx = cx;
    this.#look = look;
  }

  /** Aborted when the client went away. */
  get signal(): AbortSignal {
    return this.#sink.signal;
  }

  /** The render context the patches are rendered with. */
  get context(): RenderContext {
    return this.#cx;
  }

  /** Patches rendered markup with any options. */
  patch(content: Html, opts: PatchOptions = {}): void {
    this.#sink.write(patchElementsEvent(render(content, this.#cx), opts));
  }

  /** Morphs the elements by their ids. */
  outer(content: Html): void {
    this.patch(content);
  }

  /** The page, wrapped in `#fw-page`, as a document has it. */
  page(content: Html): void {
    this.patch(wrapPage(content));
  }

  /** Removes the selected element and inserts the content (a modal dialog the answer closes). */
  replace(selector: string, content: Html): void {
    this.patch(content, { selector, mode: "replace" });
  }

  inner(selector: string, content: Html): void {
    this.patch(content, { selector, mode: "inner" });
  }

  append(selector: string, content: Html): void {
    this.patch(content, { selector, mode: "append" });
  }

  prepend(selector: string, content: Html): void {
    this.patch(content, { selector, mode: "prepend" });
  }

  remove(selector: string): void {
    this.#sink.write(patchElementsEvent("", { selector, mode: "remove" }));
  }

  focus(elementId: string): void {
    this.#sink.write(focusEvent(elementId));
  }

  closeDialog(elementId: string): void {
    this.#sink.write(closeDialogEvent(elementId));
  }

  /** Navigates to a local path. */
  redirect(path: string): void {
    this.#sink.write(redirectEvent(path));
  }

  /** Replaces the address bar's URL with a local path. */
  replaceUrl(path: string): void {
    this.#sink.write(replaceUrlEvent(path));
  }

  /** Appends a flash message to the flash stack. */
  flash(kind: FlashKind, summary: string, detail = ""): void {
    this.append(`#${FLASH_STACK_ID}`, this.#look.flashMessage({ kind, summary, detail }));
  }

  /** Patches signals (`datastar-patch-signals`). */
  signals(signals: Readonly<Record<string, unknown>>): void {
    this.#sink.write(patchSignalsEvent(signals));
  }

  /** Keeps a live stream open. */
  ping(): void {
    this.#sink.write(PING_EVENT);
  }
}

function wrapPage(content: Html): Html {
  return h("div", { id: PAGE_ID }, content);
}

function checkFlashes(m: Readonly<Record<string, Flash>>): string | undefined {
  for (const [key, f] of Object.entries(m)) {
    if (!FLASH_KEY.test(key)) return `views: flash key ${JSON.stringify(key)} must match [a-z0-9-]{1,64}`;
    if (f.kind !== undefined && !["success", "info", "warn", "error"].includes(f.kind)) {
      return `views: flash ${JSON.stringify(key)} has the unknown kind ${JSON.stringify(f.kind)}`;
    }
  }
  return undefined;
}

function cookie(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function cssVersion(css: string): { readonly version: string; readonly etag: string } {
  const h = createHash("sha256").update(css).digest("hex");
  return { version: h.slice(0, 12), etag: `"${h.slice(0, 32)}"` };
}

class SourceFailed extends Error {
  override readonly name = "SourceFailed";
}

/**
 * The pages of a server-rendered UI (contract sections 5, 6, 8, 9 and 18): one template answered as a full
 * document, or as a Datastar patch of `#fw-page` when Datastar asks; the page policy and the document headers;
 * the flash cookie across a redirect; the application's theme and a client's override.
 */
export class Views {
  readonly assets: Assets;
  readonly look: Look;
  readonly #o: ViewsOptions;
  readonly #csp: string;
  readonly #stylesheets: readonly string[];
  readonly #sessionExpired: string;

  private constructor(assets: Assets, o: ViewsOptions, csp: string, stylesheets: readonly string[], sessionExpired: string) {
    this.assets = assets;
    this.look = o.look;
    this.#o = o;
    this.#csp = csp;
    this.#stylesheets = stylesheets;
    this.#sessionExpired = sessionExpired;
  }

  /** Checks the options: a bad policy source, flash, script, stylesheet, theme or login is an error at build. */
  static create(assets: Assets, o: ViewsOptions): Result<Views, string> {
    const csp = pagePolicy(o.pagePolicy);
    if (!csp.ok) return csp;
    const flashProblem = checkFlashes(o.flashes ?? {});
    if (flashProblem !== undefined) return err(flashProblem);
    const scripts = checkScripts(assets, o.documentScripts ?? []);
    if (scripts !== undefined) return err(scripts);
    const sheets = [o.look.stylesheet(), ...(o.stylesheets ?? [])];
    for (const s of sheets) {
      if (!s.endsWith(".css") || !assets.has(s)) return err(`views: stylesheet ${JSON.stringify(s)} is not a CSS asset (assets: ${assets.names().join(", ")})`);
    }
    const extra = [...(o.stylesheets ?? [])];
    if (o.theme !== undefined) {
      const body = assets.content(o.theme);
      if (body === undefined || !o.theme.endsWith(".css")) return err(`views: theme ${JSON.stringify(o.theme)} is not a CSS asset (assets: ${assets.names().join(", ")})`);
      const problem = checkThemeFile(new TextDecoder().decode(body));
      if (problem !== undefined) return err(`views: theme ${o.theme}: ${problem}`);
      extra.unshift(o.theme);
    }
    const stylesheets: string[] = [o.look.stylesheet()];
    for (const s of extra) if (!stylesheets.includes(s)) stylesheets.push(s);
    let sessionExpired = "";
    if (o.login !== undefined) {
      const param = o.login.param ?? DEFAULT_LOGIN_PARAM;
      if (!LOGIN_PATH.test(o.login.path) || !isLocalPath(o.login.path)) {
        return err(`views: login path ${JSON.stringify(o.login.path)} must be a local path matching /[A-Za-z0-9/_-]* (one leading slash)`);
      }
      if (!LOGIN_PARAM.test(param)) return err(`views: login parameter ${JSON.stringify(param)} must match [A-Za-z][A-Za-z0-9_]*`);
      sessionExpired =
        "evt.detail.type === 'error' && evt.detail.argsRaw.status === '401' && window.location.assign('" +
        `${o.login.path}?${param}=' + encodeURIComponent(location.pathname + location.search))`;
    }
    return ok(new Views(assets, o, csp.value, stylesheets, sessionExpired));
  }

  /** The render context of a request: its locale and words, and what the look puts there. */
  context(req: Request): RenderContext {
    const l = this.#o.locales;
    const bundle = l?.bundle ?? kitBundle();
    const cx = RenderContext.of(bundle.messages(l === undefined ? "en" : l.resolver.resolve(req)));
    return this.look.context(cx, this.assets);
  }

  /** The page as a document, or as a patch of `#fw-page` when Datastar asks (always 200 then). */
  async page(req: Request, title: string, content: Html, opts: PageOptions = {}): Promise<Response> {
    const status = opts.status ?? 200;
    if (!Number.isInteger(status) || status < 200 || status > 599 || status === 204 || status === 304) {
      throw new Error(`views: ${status} is not a status a document can have`);
    }
    const scripts = checkScripts(this.assets, opts.scripts ?? []);
    if (scripts !== undefined) throw new Error(scripts);
    if (isDatastar(req)) return this.stream(req, (p) => p.page(content), opts);
    return this.#document(req, title, content, opts, status);
  }

  async #document(req: Request, title: string, content: Html, opts: PageOptions, status: number): Promise<Response> {
    const theme = await this.#clientThemeFor(req, opts.ctx);
    if (!theme.ok) this.#report(req, theme.error);
    const cx = this.context(req);
    const shell = this.#o.shell?.(req, opts.ctx, { brand: theme.ok ? theme.value.theme.brand : undefined, edit: opts.shellEdit });
    const { messages: flashes, hadCookie } = this.#takeFlash(req, cx);
    const cssUrls = this.#stylesheets.map((s) => this.assets.url(s));
    if (theme.ok && theme.value.css !== "") cssUrls.push(`${this.clientThemePath()}?v=${cssVersion(theme.value.css).version}`);
    const seen = ["datastar.js"];
    const scriptUrls: string[] = [];
    for (const s of [...(this.#o.documentScripts ?? []), ...(opts.scripts ?? [])]) {
      if (!seen.includes(s)) {
        seen.push(s);
        scriptUrls.push(this.assets.url(s));
      }
    }
    const stack = this.look.flashStack(FLASH_STACK_ID, fragment([...flashes, ...(opts.flashes ?? [])].map((f) => this.look.flashMessage(f))));
    const inner = fragment(stack, wrapPage(content));
    const html =
      "<!DOCTYPE html>" +
      render(
        h(
          "html",
          { lang: cx.locale, ...this.look.htmlAttrs(req, shell !== undefined) },
          h(
            "head",
            null,
            h("meta", { charset: "utf-8" }),
            h("meta", { name: "viewport", content: "width=device-width, initial-scale=1" }),
            h("title", null, title + (this.#o.titleSuffix ?? "")),
            // the one data: URL of a document: no favicon request (the URL check would block it as written)
            raw('<link rel="icon" href="data:,">'),
            cssUrls.map((u) => h("link", { rel: "stylesheet", href: u })),
            h("script", { type: "module", src: this.assets.url("datastar.js") }),
            scriptUrls.map((u) => h("script", { type: "module", src: u })),
          ),
          h("body", this.#sessionExpired === "" ? null : { "data-on:datastar-fetch": this.#sessionExpired }, shell === undefined ? this.look.main(inner) : shell(inner)),
        ),
        cx,
      );
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": policyForScripts(this.#csp, seen),
      "Cross-Origin-Opener-Policy": "same-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": opts.noStore === true ? "no-store" : "private, no-cache",
    });
    if (hadCookie) headers.append("Set-Cookie", this.#flashCookie(req, "", 0));
    return new Response(html, { status, headers });
  }

  /** A Datastar answer whose events are written by `fn` before it is sent (always 200, no page policy). */
  async stream(req: Request, fn: (p: Patches) => void | Promise<void>, opts: StreamOptions = {}): Promise<Response> {
    const cx = this.context(req);
    return datastarAnswer(req, (sink) => fn(new Patches(sink, cx, this.look)), opts.noStore === true);
  }

  /** A Datastar answer sent at once and written to while `fn` runs (live updates). */
  live(req: Request, fn: (p: Patches) => void | Promise<void>, opts: StreamOptions & { readonly onError?: (e: unknown) => void } = {}): Response {
    const cx = this.context(req);
    return datastarLive(req, (sink) => fn(new Patches(sink, cx, this.look)), opts);
  }

  #flashCookie(req: Request, value: string, maxAge: number): string {
    const c = `${FLASH_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax`;
    return this.#o.plainHttpCookies === true && new URL(req.url).protocol === "http:" ? c : `${c}; Secure`;
  }

  /** The `Set-Cookie` value that carries a registered flash key to the next document (contract section 9). */
  flashCookie(req: Request, key: string): Result<string, string> {
    if (!FLASH_KEY.test(key)) return err("views: a flash key must match [a-z0-9-]{1,64}");
    if (this.#o.flashes?.[key] === undefined) return err(`views: flash key ${JSON.stringify(key)} is not registered (flashes)`);
    return ok(this.#flashCookie(req, key, FLASH_MAX_AGE));
  }

  /**
   * The answer to a native form post that succeeded (contract section 8 rule 4): `303` to a local path with the
   * flash cookie; a Datastar request, which cannot follow a `303`, gets the cookie and a redirect patch.
   */
  async seeOther(req: Request, path: string, flashKey?: string, opts: StreamOptions = {}): Promise<Result<Response, string>> {
    if (!isLocalPath(path)) return err("views: the target must be a local path");
    let setCookie: string | undefined;
    if (flashKey !== undefined && flashKey !== "") {
      const c = this.flashCookie(req, flashKey);
      if (!c.ok) return c;
      setCookie = c.value;
    }
    let res: Response;
    if (isDatastar(req)) {
      res = await this.stream(req, (p) => p.redirect(path), opts);
    } else {
      res = new Response(null, { status: 303, headers: { Location: path } });
    }
    if (setCookie !== undefined) res.headers.append("Set-Cookie", setCookie);
    return ok(res);
  }

  #takeFlash(req: Request, cx: RenderContext): { readonly messages: Flash[]; readonly hadCookie: boolean } {
    const value = cookie(req.headers.get("Cookie"), FLASH_COOKIE);
    if (value === undefined) return { messages: [], hadCookie: false };
    const f = FLASH_KEY.test(value) ? this.#o.flashes?.[value] : undefined;
    if (f === undefined) return { messages: [], hadCookie: true };
    const m = cx.messages;
    return {
      messages: [
        {
          ...f,
          summary: m.has(`flash.${value}`) ? m.t(`flash.${value}`) : f.summary,
          ...(m.has(`flash.${value}.detail`) ? { detail: m.t(`flash.${value}.detail`) } : {}),
        },
      ],
      hadCookie: true,
    };
  }

  /** The path of the client's stylesheet: `<prefix>client/theme.css`. */
  clientThemePath(): string {
    return `${this.assets.prefix}${CLIENT_THEME_FILE}`;
  }

  async #clientThemeFor(req: Request, ctx: Context | undefined): Promise<Result<{ readonly theme: ClientTheme; readonly css: string }, Error>> {
    const c = this.#o.clientTheme;
    if (c === undefined) return ok({ theme: {}, css: "" });
    let theme: ClientTheme;
    try {
      theme = await c.source(req, ctx);
    } catch (e) {
      return err(new SourceFailed(`views: the client theme's source failed: ${(e as Error).message}`));
    }
    const problem = clientThemeProblem(theme);
    if (problem !== undefined) return err(new Error(`views: the client theme is refused: ${problem}`));
    const tokens = theme.tokens ?? {};
    return ok({ theme, css: tokenValuesEmpty(tokens) ? "" : tokenValuesCss(tokens) });
  }

  #report(req: Request, e: Error): void {
    this.#o.clientTheme?.report?.(req, e);
  }

  /**
   * The client's stylesheet (contract section 18 rule 10), for the request's own Context: `200` with a year's
   * private cache for the current version, `private, no-cache` otherwise, `304` on a matching `If-None-Match`,
   * `404` when the client has no tokens, `503` with `no-store` when the source fails.
   */
  async clientTheme(req: Request, ctx: Context | undefined): Promise<Response> {
    const theme = await this.#clientThemeFor(req, ctx);
    if (!theme.ok) {
      this.#report(req, theme.error);
      if (theme.error instanceof SourceFailed) {
        return new Response("the theme is unavailable\n", { status: 503, headers: { "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8" } });
      }
    }
    const css = theme.ok ? theme.value.css : "";
    if (css === "") return new Response("404 page not found\n", { status: 404, headers: { "Cache-Control": "private, no-cache", "Content-Type": "text/plain; charset=utf-8" } });
    const { version, etag } = cssVersion(css);
    const headers = new Headers({
      "Cache-Control": new URL(req.url).searchParams.get("v") === version ? "private, max-age=31536000, immutable" : "private, no-cache",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
    });
    const inm = req.headers.get("If-None-Match") ?? "";
    if (inm.split(",").some((t) => ["*", etag, `W/${etag}`].includes(t.trim()))) return new Response(null, { status: 304, headers });
    headers.set("Content-Type", "text/css; charset=utf-8");
    headers.set("Content-Length", String(new TextEncoder().encode(css).byteLength));
    return new Response(req.method === "HEAD" ? null : css, { status: 200, headers });
  }

  /** The routes of the views: the client stylesheet's, only when a client theme is configured. */
  routes(): readonly Route[] {
    if (this.#o.clientTheme === undefined) return [];
    return [
      route({
        method: "GET",
        path: this.clientThemePath(),
        module: "ui",
        auth: { context: true },
        handler: (req, c) => this.clientTheme(req, c.ctx),
      }),
    ];
  }
}

function checkScripts(assets: Assets, scripts: readonly string[]): string | undefined {
  for (const s of scripts) {
    if (!s.endsWith(".js") || !assets.has(s)) return `views: script ${JSON.stringify(s)} is not a JavaScript asset (assets: ${assets.names().join(", ")})`;
  }
  return undefined;
}
