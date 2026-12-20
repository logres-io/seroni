import {
  err,
  errorFields,
  ok,
  startupError,
  type Boot,
  type Context,
  type Declarations,
  type Logger,
  type Module,
  type Result,
  type StartupError,
} from "@seroni/core";
import { datastarHeaders, isDatastar, Assets, Views, type AssetsOptions, type Look, type PagePolicyOptions, type Patches, type ViewsOptions } from "@seroni/views";
import type { Route } from "@seroni/http";
import type { ClientTheme } from "@seroni/theme";
import { classify, type FailResult, type Failure } from "./failure.ts";
import { live, type LiveOptions } from "./live.ts";
import { checkPushGateway, PUSH_SCRIPT } from "./push.ts";
import { kitLook } from "@seroni/kit";

/** The UI module's id, and the `module` of its routes. */
export const UI_MODULE_ID = "ui" as const;

/** What the UI module's declaration hands back (it declares no settings: what the UI does is code, set with the options of `build`). */
export interface UiDeclared {
  /** Builds the module from the environment of `boot` (`Boot.appEnv`, read once: contract section 21 rule 6). */
  build(boot: Boot, options?: UiOptions): Result<Ui, StartupError>;
}

/** The options of {@link UiDeclared.build}. */
export interface UiOptions {
  /** The component kit the documents are rendered with: `kitLook` of `@seroni/kit` unless the application has its own copy. */
  readonly look?: Look;
  /** Options of `Assets.load`: a prefix other than `/fw-ui/`, application files. */
  readonly assets?: AssetsOptions;
  /**
   * Options of `Views.create`: the shell, the title suffix, the login, the flash messages, extra image hosts for the
   * page policy (`pagePolicy.imageSources`), further stylesheets. The push gateway's origin is added by
   * `pushGateway`, not here (a `pagePolicy.connectSources` and `documentScripts` given here are kept and added to).
   * The module adds `plainHttpCookies` itself when `APP_ENV` is `local` or `test`.
   */
  readonly views?: Omit<ViewsOptions, "look" | "theme" | "clientTheme">;
  /** Serve the static files compressed (Brotli or gzip from `Accept-Encoding`, kept per coding; contract section 12). */
  readonly compress?: boolean;
  /**
   * The application's theme (contract section 18 rule 7): the CSS file `name` with its `body` of design token values,
   * served as an asset and linked after the kit's stylesheet. The build fails when it does not pass the theme check.
   */
  readonly theme?: { readonly name: string; readonly body: string };
  /**
   * Lets each client override token values and the shell's logo (contract section 18 rules 9 to 12): `source`
   * returns the theme of the request's client, typically a client setting; an empty theme is "no override". The build
   * registers `GET <prefix>client/theme.css` with the Context resolved, so the stylesheet is always the requester's
   * own client's. A document of a route without a Context gets no override. A failing source or a refused theme is
   * logged (without the values) and the page renders with the application's theme.
   */
  readonly clientTheme?: (ctx: Context, req: Request) => Promise<ClientTheme> | ClientTheme;
  /**
   * The platform's push gateway base URL, `{platform}/api`, as the browser reaches it (the Logres module's
   * `pushBaseUrl` gives it; `undefined` while that module is disabled), so pages update the moment a
   * push arrives (contract section 21): the gateway's origin joins the page policy's connect sources and `fc-push.js`
   * loads in every document. Empty is no gateway: pages stay live through the polling bridge ({@link live}). See
   * {@link checkPushGateway} for what each environment accepts.
   */
  readonly pushGateway?: string;
}

/** The UI module's declaration: `const ui = app.module(UiModule)` while declaring, `ui.build(boot, { look })` in the build function. */
export const UiModule: Module<UiDeclared> = {
  id: UI_MODULE_ID,
  declare(_d: Declarations): UiDeclared {
    return { build: (boot, options) => buildUi(boot.appEnv, boot.logger, options) };
  },
};

/** The built UI module: the static files, the views handlers render with, the failure mapping and the live bridge. */
export class Ui {
  /** The assets (URLs for the pages' own links, names). */
  readonly assets: Assets;
  /** What handlers render pages and answers with. */
  readonly views: Views;
  /** The push gateway's base URL the module was built with, empty for none (`pushGateway`). */
  readonly pushGateway: string;
  /** The gateway is plain http on a loopback host, which the build takes in `local` and `test` only. */
  readonly pushLoopback: boolean;
  readonly #routes: readonly Route[];
  readonly #logger: Logger;

  /** Made by {@link buildUi}. */
  constructor(parts: {
    readonly assets: Assets;
    readonly views: Views;
    readonly routes: readonly Route[];
    readonly logger: Logger;
    readonly pushGateway: string;
    readonly pushLoopback: boolean;
  }) {
    this.assets = parts.assets;
    this.views = parts.views;
    this.#routes = parts.routes;
    this.#logger = parts.logger;
    this.pushGateway = parts.pushGateway;
    this.pushLoopback = parts.pushLoopback;
  }

  /** The module's routes: `GET <prefix>{name}` for each static file, the sprite alias `/icons/lucide-sprite.svg`, and the client stylesheet's when `clientTheme` is set. Pass them among the server's routes. */
  routes(): readonly Route[] {
    return this.#routes;
  }

  #log(req: Request, f: Failure, error: unknown): void {
    const path = new URL(req.url).pathname;
    if (f.expected()) {
      this.#logger.info("ui: action refused", { path, status: f.status, code: f.code, message: f.message });
      return;
    }
    this.#logger.error("ui: handler failed", { path, ...errorFields(error) });
  }

  /**
   * Patches the failure into the page's flash stack, on a stream the handler has already opened (the status line is
   * sent, so the failure can only be a patch).
   */
  flashFailure(p: Patches, req: Request, error: unknown): void {
    const f = classify(error);
    this.#log(req, f, error);
    p.flash("error", f.title(), f.message);
  }

  /**
   * Answers `error` for a request that can only show a patch. On a Datastar request the result carries the answer:
   * status 200 and one error flash message (Datastar discards the body of any other status). On a native request
   * nothing is written and the result has no response: the handler re-renders the form with the failure when
   * `failure.rerender()` (`views.page(req, title, form, { status: failure.formStatus() })`, with `failure.message`
   * and `failure.details` in the page), and otherwise returns the error for the framework to answer.
   *
   * ```ts
   * const { failure, response } = await ui.fail(req, error);
   * if (response !== undefined) return response;
   * if (!failure.rerender()) return err(error);
   * return ui.views.page(req, "New order", orderForm(failure), { status: failure.formStatus() });
   * ```
   */
  async fail(req: Request, error: unknown): Promise<FailResult> {
    const failure = classify(error);
    if (!isDatastar(req)) {
      this.#log(req, failure, error);
      return { failure };
    }
    try {
      return { failure, response: await this.views.stream(req, (p) => this.flashFailure(p, req, error)) };
    } catch (e) {
      // a stream that fails to write has nobody to tell
      this.#logger.debug("ui: failure patch not delivered", errorFields(e));
      return { failure, response: new Response(null, { status: 200, headers: datastarHeaders() }) };
    }
  }

  /**
   * The polling bridge of this module's views ({@link live}): a render error ends the stream and is logged at
   * warning level.
   */
  live(req: Request, render: (patches: Patches) => void | Promise<void>, opts: LiveOptions = {}): Response {
    return live(this.views, req, render, {
      onError: (e) => this.#logger.warn("ui: a live stream ended", errorFields(e)),
      ...opts,
    });
  }
}

function isLocal(environment: string): boolean {
  return environment === "local" || environment === "test";
}

/**
 * Builds the module: loads the assets, builds the views and the route table. Every problem is a `StartupError`
 * naming the module. `environment` is `Boot.appEnv` (the only place the module reads it from: contract section 21
 * rule 6); {@link UiDeclared.build} calls this with the boot's. Exported for a caller with no `Boot`, and for tests
 * that run a row of the environment table.
 */
export function buildUi(environment: string, logger: Logger, options: UiOptions = {}): Result<Ui, StartupError> {
  const fail = (message: string): Result<Ui, StartupError> => err(startupError([{ module: UI_MODULE_ID, message }]));

  const assetOptions: AssetsOptions = {
    ...options.assets,
    ...(options.compress === true ? { compression: true } : {}),
    ...(options.theme !== undefined ? { files: [...(options.assets?.files ?? []), { name: options.theme.name, body: options.theme.body }] } : {}),
  };
  const assets = Assets.load(assetOptions);
  if (!assets.ok) return fail(assets.error);

  const gateway = checkPushGateway(environment, options.pushGateway ?? "", (m) => logger.warn(m));
  if (!gateway.ok) return fail(gateway.error);

  const userViews = options.views ?? {};
  let pagePolicy: PagePolicyOptions | undefined = userViews.pagePolicy;
  let documentScripts = userViews.documentScripts;
  if (gateway.value.gateway !== "") {
    // the element may be patched into any page, so every document loads its script, and the policy lets a script
    // reach the gateway's origin and nothing else
    pagePolicy = {
      ...pagePolicy,
      connectSources: [...(pagePolicy?.connectSources ?? []), gateway.value.origin],
      ...(gateway.value.loopback ? { loopbackConnectSources: true } : {}),
    };
    documentScripts = [...(documentScripts ?? []), PUSH_SCRIPT];
  }
  const clientTheme = options.clientTheme;
  const viewsOptions: ViewsOptions = {
    ...userViews,
    look: options.look ?? kitLook,
    ...(isLocal(environment) ? { plainHttpCookies: true } : {}),
    ...(pagePolicy !== undefined ? { pagePolicy } : {}),
    ...(documentScripts !== undefined ? { documentScripts } : {}),
    ...(options.theme !== undefined ? { theme: options.theme.name } : {}),
    ...(clientTheme !== undefined
      ? {
          clientTheme: {
            // a request without a Context has no override
            source: async (req: Request, ctx: Context | undefined) => (ctx === undefined ? {} : await clientTheme(ctx, req)),
            report: (_req: Request, e: Error) => logger.warn("ui: the client theme is not applied", errorFields(e)),
          },
        }
      : {}),
  };
  const views = Views.create(assets.value, viewsOptions);
  if (!views.ok) return fail(views.error);

  return ok(
    new Ui({
      assets: assets.value,
      views: views.value,
      routes: [...assets.value.routes(), ...views.value.routes()],
      logger,
      pushGateway: gateway.value.gateway,
      pushLoopback: gateway.value.loopback,
    }),
  );
}
