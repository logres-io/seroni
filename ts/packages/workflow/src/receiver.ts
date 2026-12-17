import { err, ok, startupError, type Result, type StartupError } from "@seroni/core";
import {
  DispatchResults,
  type EventTypeDef,
  type ProcessDef,
  type Receivers,
} from "@seroni/logres";
import { ENDPOINT_NAME, MODULE_ID, endedType, jobCodePattern, processCode } from "./constants.ts";
import { parseDelivery } from "./jobs.ts";
import type { Workflows } from "./module.ts";

/** Sync definitions contributed by the workflow module for the application's catalog. */
export interface WorkflowDefinitions {
  /** The event type of a run that ended. */
  readonly eventTypes: readonly (EventTypeDef & { readonly description: string })[];
  /** One Process per registered workflow, its body the Mermaid diagram. */
  readonly processes: readonly ProcessDef[];
}

function problem(key: string, message: string): Result<never, StartupError> {
  return err(startupError([{ module: MODULE_ID, key, message }]));
}

/** The sync definitions for the workflows registered on `workflows` under `application`. */
export function workflowDefinitions(workflows: Workflows, application: string): WorkflowDefinitions {
  return {
    eventTypes: [
      {
        code: endedType(application),
        name: "Workflow run ended",
        description:
          "A workflow run reached a terminal state: COMPLETED, FAILED or CANCELLED. The data names the run, its workflow, version and states, the error code of a failed run, who started it and the instants; never its input, data, output, payloads or messages.",
      },
    ],
    processes: workflows.definitions().map((d) => ({
      code: processCode(application, d.name),
      name: d.name,
      description: d.description ?? "Durable workflow state machine generated from code.",
      body: d.mermaid,
      diagramType: "mermaid",
      tags: ["workflow"],
    })),
  };
}

/**
 * The receiving half of the workflows: tells `workflows` where the platform delivers its dispatch
 * jobs, `{subscription-target-base-url}{prefix}/dispatch/workflows`, with the application's code
 * on the platform as the first segment of every job's code, and registers the one handler of the
 * named endpoint `workflows` for `{application}:workflow:*`.
 *
 * Returns the definitions the application adds to its sync catalog (the end event type and the
 * Processes of the registered workflows). Register every workflow before calling it.
 */
export function serveWorkflows(receivers: Receivers, workflows: Workflows): Result<WorkflowDefinitions, StartupError> {
  if (workflows.deliversLocally()) {
    return problem(
      "serveWorkflows",
      "the workflow module was built with localDelivery, which delivers the workflows' dispatch jobs in this process; it cannot be used together with the platform's receiver: remove the option, or do not serve the receiver",
    );
  }
  const application = receivers.application;
  let target: string;
  try {
    target = receivers.dispatchTarget(ENDPOINT_NAME);
  } catch (e: unknown) {
    return problem("flowcatalyst.subscription-target-base-url", e instanceof Error ? e.message : String(e));
  }
  const bound = workflows.deliverTo(application, target);
  if (!bound.ok) return problem("flowcatalyst.subscription-target-base-url", bound.error);
  try {
    receivers.onDispatchNamed(ENDPOINT_NAME, jobCodePattern(application), async (ctx, delivery, signal) => {
      let raw: unknown = delivery.data;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        try {
          raw = JSON.parse(delivery.rawBody);
        } catch {
          raw = undefined;
        }
      }
      const parsed = parseDelivery(raw);
      if (!parsed.ok) return DispatchResults.reject(parsed.error);
      const out = await workflows.deliver(ctx, parsed.value, signal);
      if (!out.ok) throw new Error(out.error.message);
      const wait = out.value.retryInMs ?? 0;
      return wait > 0 ? DispatchResults.defer(wait) : DispatchResults.ack();
    });
  } catch (e: unknown) {
    return problem("serveWorkflows", e instanceof Error ? e.message : String(e));
  }
  return ok(workflowDefinitions(workflows, application));
}
