import { h, id, path, withContext, type Html } from "@seroni/views";
import { Alert, Badge, Tag, type BadgeVariant, type TagSeverity } from "./display.ts";
import { cls } from "./kit.ts";
import { gatewayListener, PushListener } from "./push.ts";

/** A durable workflow run's lifecycle state (workflows contract section 3.1). */
export type WorkflowState = "QUEUED" | "RUNNING" | "SLEEPING" | "WAITING" | "RETRYING" | "COMPLETED" | "FAILED" | "CANCELLED";

const STATE_KEYS: ReadonlyMap<string, string> = new Map([
  ["QUEUED", "kit.workflow.state.queued"],
  ["RUNNING", "kit.workflow.state.running"],
  ["SLEEPING", "kit.workflow.state.sleeping"],
  ["WAITING", "kit.workflow.state.waiting"],
  ["RETRYING", "kit.workflow.state.retrying"],
  ["COMPLETED", "kit.workflow.state.completed"],
  ["FAILED", "kit.workflow.state.failed"],
  ["CANCELLED", "kit.workflow.state.cancelled"],
]);

const SEVERITY: ReadonlyMap<string, TagSeverity> = new Map<string, TagSeverity>([
  ["QUEUED", "secondary"],
  ["RUNNING", "info"],
  ["SLEEPING", "secondary"],
  ["WAITING", "warn"],
  ["RETRYING", "warn"],
  ["COMPLETED", "success"],
  ["FAILED", "danger"],
  ["CANCELLED", "secondary"],
]);

/** One business-facing milestone of {@link WorkflowProgress}. */
export interface WorkflowStageProps {
  readonly key?: string;
  readonly label: string;
  /** `done`, `current`, `failed` or `pending`; anything else shows as pending. */
  readonly status?: string;
}

/** The props of {@link WorkflowProgress}. */
export interface WorkflowProgressProps {
  /** The element id a patch replaces (required). */
  readonly id: string;
  /** Empty is the catalog's `kit.workflow.title`. */
  readonly title?: string;
  readonly state: WorkflowState;
  readonly stages?: readonly WorkflowStageProps[];
  /** Shown while WAITING. */
  readonly waitLabel?: string;
  /** Shown for FAILED. */
  readonly errorMessage?: string;
  /** The path of the stream that patches the component while the run is active (stream mode). */
  readonly live?: string;
  /** Gateway mode: all four or none, as for the long-run component. */
  readonly gateway?: string;
  readonly topic?: string;
  readonly ticketUrl?: string;
  readonly refresh?: string;
  /** The push listener's: allows a plain-http loopback gateway (local and test only). */
  readonly allowLoopback?: boolean;
  readonly class?: string;
}

function stageVariant(status: string | undefined): BadgeVariant {
  switch (status) {
    case "done":
      return "success";
    case "current":
      return "info";
    case "failed":
      return "destructive";
    default:
      return "outline";
  }
}

/**
 * long-run.md ("Two ways to stay live") and the workflows contract's progress section: a milestone stepper for a
 * durable workflow run, patched while the run is active over its stream (`live`) or one render at a time when a push
 * arrives (gateway mode). An unknown state shows as QUEUED.
 */
export function WorkflowProgress(p: WorkflowProgressProps): Html {
  const state = SEVERITY.has(p.state) ? p.state : "QUEUED";
  const active = state !== "COMPLETED" && state !== "FAILED" && state !== "CANCELLED";
  const titleId = `${id(p.id)}-title`;
  // checked in every state, as Go's push() is, though the listener is rendered only while the run is active
  const listener = gatewayListener(p.id, p.live ?? "", p.gateway ?? "", p.topic ?? "", p.ticketUrl ?? "", p.refresh ?? "", p.allowLoopback === true);
  const push = listener !== undefined && active ? listener : undefined;
  const live = listener === undefined && (p.live ?? "") !== "" && active ? path(p.live as string) : "";
  const stages = p.stages ?? [];
  return withContext((cx) => {
    const title = (p.title ?? "") !== "" ? (p.title as string) : cx.messages.t("kit.workflow.title");
    return h(
      "div",
      {
        class: cls("fc-long-run", p.class),
        id: id(p.id),
        "data-state": state.toLowerCase(),
        role: "group",
        "aria-labelledby": titleId,
        "data-live-url": live !== "" ? live : undefined,
        "data-init": live !== "" ? "@get(el.dataset.liveUrl, {retry: 'always', retryMaxCount: Infinity})" : undefined,
      },
      push !== undefined ? PushListener(push) : null,
      h(
        "div",
        { class: "fc-long-run-head" },
        h("span", { class: "fc-long-run-title", id: titleId }, title),
        h("span", { role: "status" }, Tag({ severity: SEVERITY.get(state) as TagSeverity, label: cx.messages.t(STATE_KEYS.get(state) as string) })),
      ),
      stages.length > 0
        ? h(
            "ol",
            { class: "flex flex-wrap gap-2" },
            stages.map((st) => h("li", null, Badge({ variant: stageVariant(st.status) }, st.label))),
          )
        : null,
      (p.waitLabel ?? "") !== "" && state === "WAITING" ? h("p", { class: "fc-long-run-note" }, p.waitLabel) : null,
      state === "FAILED"
        ? Alert({ variant: "destructive", icon: "circle-x", title: cx.messages.t("kit.workflow.failed"), description: p.errorMessage })
        : null,
    );
  });
}
