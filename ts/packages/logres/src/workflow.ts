import { ok, type Result, type StartupError } from "@seroni/core";
import { endedType, processCode, type Workflows } from "@seroni/workflow";
import type { EventTypeDef, ProcessDef } from "./definitions.ts";
import { platformOf, receiversOf, serveConsumer, type ServeOn } from "./serve.ts";

/** The definitions the workflows add to the application's. */
export interface WorkflowDefinitions {
  /** The event type of a run that ended. */
  readonly eventTypes: readonly (EventTypeDef & { readonly description: string })[];
  /** One Process per registered workflow, its body the Mermaid diagram. */
  readonly processes: readonly ProcessDef[];
}

/** The sync definitions for the workflows registered on `workflows` under `application`. */
export function workflowDefinitions(workflows: Workflows, application: string): WorkflowDefinitions {
  return {
    eventTypes: [
      {
        code: endedType(application),
        name: "Workflow run ended",
        description:
          "A durable workflow reached a terminal state (COMPLETED, FAILED, or CANCELLED). Carries ids, workflow kind, version, state, current state, error code and timestamps; never payloads or customer error messages.",
      },
    ],
    processes: workflows.definitions().map((d) => ({
      code: processCode(application, d.name),
      name: d.name,
      description: d.description || "Durable workflow state machine generated from code.",
      body: d.mermaid,
      diagramType: "mermaid",
      tags: ["workflow"],
    })),
  };
}

/**
 * The receiving half of the workflows: the platform delivers their jobs to the named endpoint
 * `workflows` for `{application}:workflow:*`. Given the built module, the sync also sends the end
 * event's type and a Process per workflow. Register every workflow before calling it.
 */
export function serveWorkflows(on: ServeOn, workflows: Workflows): Result<WorkflowDefinitions, StartupError> {
  const served = serveConsumer(on, workflows, "serveWorkflows", "durable workflows");
  if (!served.ok) return served;
  const definitions = workflowDefinitions(workflows, receiversOf(on).application);
  const platform = platformOf(on);
  if (platform?.enabled === true) platform.contribute(definitions);
  return ok(definitions);
}
