import { err, ok, serviceError, type Context, type Result, type ServiceError } from "@seroni/core";
import { route, type Route } from "@seroni/http";
import { WorkflowProgress, type WorkflowProgressProps, type WorkflowStageProps, type WorkflowState } from "@seroni/kit";
import { Obj, Str } from "@seroni/schema";
import { withContext, type Html, type RenderContext } from "@seroni/views";
import { isTerminal, type RunView, type Workflows as WorkflowEngine } from "@seroni/workflow";
import { LiveDone, type LiveOptions } from "./live.ts";
import { UI_MODULE_ID, type Ui } from "./module.ts";
import { LITERAL_PREFIX, type PushListeners } from "./push.ts";

/** The path the workflow progress component's routes hang off unless `prefix` says otherwise. */
export const DEFAULT_WORKFLOW_PREFIX = "/ui";

/** The options of {@link Workflows.create}. */
export interface WorkflowsOptions {
  /** The path the routes hang off (default `/ui`): `GET {prefix}/workflows/{id}/live` and `GET .../refresh`. Literal segments. */
  readonly prefix?: string;
  /** Names a workflow run for end users by its workflow, with the render's context (its locale). Without it the kit's catalog says "Workflow progress". */
  readonly title?: (cx: RenderContext, workflow: string) => string;
  /** Options of the polling bridge ({@link live}) behind the stream route. */
  readonly live?: LiveOptions;
  /** Gateway mode when the UI module has a push gateway and the run's view names a topic, as for `LongRunsOptions.push`. */
  readonly push?: PushListeners;
}

/** What the component needs of the workflow module: `Workflows` of `@seroni/workflow` is one; a test passes a fake. */
export type WorkflowReader = Pick<WorkflowEngine, "view">;

/** The id of the element the component of run `runId` renders, which its patches replace. */
export function workflowElementId(runId: string): string {
  return `workflow-${runId}`;
}

const PARAMS = Obj({ id: Str() });

function notFound(): ServiceError {
  return serviceError(404, "NOT_FOUND", "Workflow run not found.");
}

/**
 * A durable workflow's business-facing milestone stepper on a server-rendered page (the workflows contract's
 * progress section; server-rendered UI contract section 21 rule 7), kept live while the run is active in one of the
 * two ways of `LongRuns`: gateway mode (a push listener whose event fetches one render from the refresh route) or the
 * stream route, refreshed at the polling bridge's interval. Every route requires a Context and reads the run as the
 * caller (404 for a run the caller may not read).
 */
export class Workflows {
  readonly #ui: Ui;
  readonly #wf: WorkflowReader;
  readonly #prefix: string;
  readonly #title: ((cx: RenderContext, workflow: string) => string) | undefined;
  readonly #live: LiveOptions;
  readonly #push: PushListeners | undefined;
  readonly #routes: readonly Route[];

  private constructor(ui: Ui, wf: WorkflowReader, o: WorkflowsOptions, prefix: string) {
    this.#ui = ui;
    this.#wf = wf;
    this.#prefix = prefix;
    this.#title = o.title;
    this.#live = o.live ?? {};
    this.#push = o.push;
    this.#routes = this.#makeRoutes();
  }

  /** Builds the component over the UI module and the workflow module; an error when a part is missing or the prefix is not literal path segments. */
  static create(ui: Ui | undefined, wf: WorkflowReader | undefined, opts: WorkflowsOptions = {}): Result<Workflows, string> {
    if (ui === undefined || wf === undefined) return err("ui: Workflows.create needs the UI module and the workflow module");
    const prefix = opts.prefix ?? DEFAULT_WORKFLOW_PREFIX;
    if (!LITERAL_PREFIX.test(prefix)) return err(`ui: workflow prefix ${JSON.stringify(prefix)} is not literal path segments`);
    return ok(new Workflows(ui, wf, opts, prefix));
  }

  /** The component's routes: the stream and the one render. Pass them among the server's routes. */
  routes(): readonly Route[] {
    return this.#routes;
  }

  async #read(ctx: Context, id: string): Promise<Result<RunView, ServiceError>> {
    const v = await this.#wf.view(ctx, id);
    if (!v.ok) return v;
    return v.value === undefined ? err(notFound()) : ok(v.value);
  }

  /** Reads run `runId` as `ctx` and renders its progress component; a run `ctx` may not read is a 404 error. */
  async show(ctx: Context, runId: string): Promise<Result<Html, ServiceError>> {
    const v = await this.#read(ctx, runId);
    return v.ok ? ok(this.component(v.value)) : v;
  }

  /** Renders a workflow `RunView` already in hand. */
  component(v: RunView): Html {
    return withContext((cx) => WorkflowProgress(this.props(cx, v)));
  }

  /**
   * Maps a workflow `RunView` to the kit's props, as Go's `Props` does: the stages before the current one are done,
   * the current one is current (failed when the run failed), the rest pending, and every stage is done when the run
   * completed; the wait label is that of the first active wait that is waiting and has one.
   */
  props(cx: RenderContext, v: RunView): WorkflowProgressProps {
    const mode = this.#push?.gatewayMode();
    const gateway = mode !== undefined && v.topic !== undefined && v.topic !== "";
    const wait = v.activeWaits?.find((w) => w.waiting && w.label !== undefined && w.label !== "");
    const stages = v.stages ?? [];
    const current = stages.findIndex((s) => s.key === v.stage);
    const stageProps: WorkflowStageProps[] = stages.map((st, i) => {
      let status = "pending";
      if (v.state === "COMPLETED") status = "done";
      else if (current >= 0 && i < current) status = "done";
      else if (current >= 0 && i === current) status = v.state === "FAILED" ? "failed" : "current";
      return { key: st.key, label: st.label, status };
    });
    return {
      id: workflowElementId(v.id),
      state: v.state as WorkflowState,
      ...(v.errorMessage !== undefined ? { errorMessage: v.errorMessage } : {}),
      ...(gateway
        ? {
            gateway: mode.gateway,
            topic: v.topic as string,
            ticketUrl: mode.ticketPath,
            refresh: `${this.#prefix}/workflows/${v.id}/refresh`,
            allowLoopback: mode.loopback,
          }
        : { live: `${this.#prefix}/workflows/${v.id}/live` }),
      ...(this.#title !== undefined ? { title: this.#title(cx, v.workflow) } : {}),
      ...(wait !== undefined ? { waitLabel: wait.label as string } : {}),
      ...(stageProps.length > 0 ? { stages: stageProps } : {}),
    };
  }

  #makeRoutes(): readonly Route[] {
    const base = `${this.#prefix}/workflows/{id}`;
    return [
      route({
        method: "GET",
        path: `${base}/live`,
        module: UI_MODULE_ID,
        auth: { context: true },
        params: PARAMS,
        handler: async (req, c) => {
          const id = c.params.id;
          const v = await this.#read(c.ctx, id);
          if (!v.ok) return v;
          // nothing will change: 204 also ends the browser's retries (retry: 'always')
          if (isTerminal(v.value.state)) return ok(new Response(null, { status: 204 }));
          return ok(
            this.#ui.live(
              req,
              async (p) => {
                const now = await this.#read(c.ctx, id);
                if (!now.ok) throw new LiveDone(); // the run is gone or unreadable now: nothing more to show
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
          const v = await this.#read(c.ctx, c.params.id);
          if (!v.ok) return v;
          return ok(await this.#ui.views.stream(req, (p) => p.outer(this.component(v.value))));
        },
      }),
    ];
  }
}
