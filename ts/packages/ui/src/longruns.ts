import { err, ok, type Context, type Result, type ServiceError } from "@seroni/core";
import { route, type Route } from "@seroni/http";
import { LongRun, type LongRunProps, type LongRunState } from "@seroni/kit";
import { isTerminal, type RunView, type Runs } from "@seroni/longrun";
import { Obj, Str } from "@seroni/schema";
import { withContext, type Html, type RenderContext } from "@seroni/views";
import { LiveDone, type LiveOptions } from "./live.ts";
import { UI_MODULE_ID, type Ui } from "./module.ts";
import { LITERAL_PREFIX, type PushListeners } from "./push.ts";

/** The path the long-run component's routes hang off unless `prefix` says otherwise. */
export const DEFAULT_LONG_RUN_PREFIX = "/ui";

/** The options of {@link LongRuns.create}. */
export interface LongRunsOptions {
  /** The path the routes hang off (default `/ui`): `GET {prefix}/long-runs/{id}/live`, `GET .../refresh` and `POST .../cancel`. Literal segments. */
  readonly prefix?: string;
  /**
   * Names a run for the reader by its kind ("Orders export"), with the render's context (its locale). Without it, or
   * when it answers an empty string, the kit's catalog says "Background work".
   */
  readonly title?: (cx: RenderContext, kind: string) => string;
  /** Options of the polling bridge ({@link live}) behind the stream route: the poll interval, the heartbeat. */
  readonly live?: LiveOptions;
  /**
   * Puts the component in gateway mode when the UI module has a push gateway and the run's view names a topic: the
   * page then shows a change the moment its push arrives (contract section 21; long-run.md "Two ways to stay live").
   * Without a gateway, and for a run without a topic, the component keeps its stream.
   */
  readonly push?: PushListeners;
}

/** What the component needs of the long-run module: `Runs` is one; a test passes a fake. */
export type RunsReader = Pick<Runs, "view" | "cancel">;

/** The id of the element the component of run `run` renders, which its patches replace. */
export function longRunElementId(run: string): string {
  return `long-run-${run}`;
}

const PARAMS = Obj({ id: Str() });

/**
 * The progress component of a long-running operation on a server-rendered page (long-running-operations contract
 * section 18; server-rendered UI contract section 17 rules 1 to 5 and section 21 rule 7): it renders a run's view as
 * the kit's `LongRun`, and serves the stream that patches it while the run is active, the one render a push fetches
 * and the button that asks for the run to stop.
 *
 * ```ts
 * const lr = must(LongRuns.create(ui, runs, { title: (cx, kind) => cx.messages.t("orders.export.title"), push: listeners }));
 * // mount lr.routes() with the server's routes; in a page handler:
 * const panel = await lr.show(ctx, id); // the run under the read rule
 * ```
 *
 * Every route requires a Context and reads the run as the caller (404 for a run the caller may not read); the cancel
 * route applies the cancel rule.
 */
export class LongRuns {
  readonly #ui: Ui;
  readonly #runs: RunsReader;
  readonly #prefix: string;
  readonly #title: ((cx: RenderContext, kind: string) => string) | undefined;
  readonly #live: LiveOptions;
  readonly #push: PushListeners | undefined;
  readonly #routes: readonly Route[];

  private constructor(ui: Ui, runs: RunsReader, o: LongRunsOptions, prefix: string) {
    this.#ui = ui;
    this.#runs = runs;
    this.#prefix = prefix;
    this.#title = o.title;
    this.#live = o.live ?? {};
    this.#push = o.push;
    this.#routes = this.#makeRoutes();
  }

  /** Builds the component over the UI module and the long-run module; an error when a part is missing or the prefix is not literal path segments. */
  static create(ui: Ui | undefined, runs: RunsReader | undefined, opts: LongRunsOptions = {}): Result<LongRuns, string> {
    if (ui === undefined || runs === undefined) return err("ui: LongRuns.create needs the UI module and the long-run module");
    const prefix = opts.prefix ?? DEFAULT_LONG_RUN_PREFIX;
    if (!LITERAL_PREFIX.test(prefix)) return err(`ui: long-run prefix ${JSON.stringify(prefix)} is not literal path segments`);
    return ok(new LongRuns(ui, runs, opts, prefix));
  }

  /** The component's routes: the stream, the one render and the cancel. Pass them among the server's routes. */
  routes(): readonly Route[] {
    return this.#routes;
  }

  /** Reads run `id` as `ctx` and renders it: the component a page puts where the run is shown. A run `ctx` may not read is a 404 error, as from the read route. */
  async show(ctx: Context, id: string): Promise<Result<Html, ServiceError>> {
    const v = await this.#runs.view(ctx, id);
    return v.ok ? ok(this.component(v.value)) : v;
  }

  /** Renders a view in hand (the one a start answered, or one just read). The view must have been answered to the reader of the page: its `canCancel` decides the button. */
  component(v: RunView): Html {
    return withContext((cx) => LongRun(this.props(cx, v)));
  }

  /**
   * Maps a view to the kit's props (long-run.md), field for field: the view's fields, the title from `title`, and the
   * paths of the routes. The cancel path is given only when the view's `canCancel` is true; the result link is the
   * view's, the result route, never a signed URL. In gateway mode the props name the gateway, the run's topic, the
   * ticket route and the refresh route in place of the stream.
   */
  props(cx: RenderContext, v: RunView): LongRunProps {
    const mode = this.#push?.gatewayMode();
    const gateway = mode !== undefined && v.topic !== undefined && v.topic !== "";
    return {
      id: longRunElementId(v.id),
      state: v.state as LongRunState,
      done: v.progress.done,
      total: v.progress.total,
      retrying: v.nextAttemptAt !== undefined,
      cancelRequested: v.cancelRequested,
      ...(gateway
        ? { gateway: mode.gateway, topic: v.topic as string, ticketUrl: mode.ticketPath, refresh: this.#path(v.id, "refresh"), allowLoopback: mode.loopback }
        : { live: this.#path(v.id, "live") }),
      ...(this.#title !== undefined ? { title: this.#title(cx, v.kind) } : {}),
      ...(v.canCancel ? { cancelAction: this.#path(v.id, "cancel") } : {}),
      ...(v.error !== undefined ? { errorMessage: v.error.message } : {}),
      ...(v.resultObject !== undefined
        ? { resultHref: v.resultObject.href ?? "", resultName: v.resultObject.fileName ?? "" }
        : {}),
    };
  }

  #path(run: string, action: string): string {
    return `${this.#prefix}/long-runs/${run}/${action}`;
  }

  #makeRoutes(): readonly Route[] {
    const base = `${this.#prefix}/long-runs/{id}`;
    return [
      route({
        method: "GET",
        path: `${base}/live`,
        module: UI_MODULE_ID,
        auth: { context: true },
        params: PARAMS,
        handler: async (req, c) => {
          const id = c.params.id;
          const v = await this.#runs.view(c.ctx, id);
          if (!v.ok) return v;
          // nothing will change: 204 also ends the browser's retries (retry: 'always')
          if (isTerminal(v.value.state)) return ok(new Response(null, { status: 204 }));
          return ok(
            this.#ui.live(
              req,
              async (p) => {
                const now = await this.#runs.view(c.ctx, id);
                // the run is gone or not the caller's any more: nothing more to show
                if (!now.ok) throw now.error.httpStatus < 500 ? new LiveDone() : now.error;
                p.outer(this.component(now.value));
                if (isTerminal(now.value.state)) throw new LiveDone();
              },
              this.#live,
            ),
          );
        },
      }),
      route({
        method: "GET",
        path: `${base}/refresh`,
        module: UI_MODULE_ID,
        auth: { context: true },
        params: PARAMS,
        handler: async (req, c) => {
          const v = await this.#runs.view(c.ctx, c.params.id);
          if (!v.ok) return v;
          return ok(await this.#ui.views.stream(req, (p) => p.outer(this.component(v.value))));
        },
      }),
      route({
        method: "POST",
        path: `${base}/cancel`,
        module: UI_MODULE_ID,
        auth: { context: true },
        params: PARAMS,
        handler: async (req, c) => {
          const v = await this.#runs.cancel(c.ctx, c.params.id);
          if (!v.ok) {
            const { response } = await this.#ui.fail(req, v.error);
            return response !== undefined ? ok(response) : v;
          }
          return ok(await this.#ui.views.stream(req, (p) => p.outer(this.component(v.value))));
        },
      }),
    ];
  }
}
