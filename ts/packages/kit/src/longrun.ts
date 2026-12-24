import { h, id, path, refuse, withContext, type Html } from "@seroni/views";
import { Button } from "./button.ts";
import { Alert, Tag, type TagSeverity } from "./display.ts";
import { cls } from "./kit.ts";
import { gatewayListener, PushListener, type PushListenerProps } from "./push.ts";
import { Progress, type ProgressProps } from "./surface.ts";

/** long-run.md's `state`: a run's state as its view names it. */
export type LongRunState = "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";

const STATE_KEYS: Readonly<Record<LongRunState, string>> = {
  QUEUED: "kit.long_run.state.queued",
  RUNNING: "kit.long_run.state.running",
  SUCCEEDED: "kit.long_run.state.succeeded",
  FAILED: "kit.long_run.state.failed",
  CANCELLED: "kit.long_run.state.cancelled",
};

const SEVERITY: Readonly<Record<LongRunState, TagSeverity>> = {
  QUEUED: "secondary",
  RUNNING: "info",
  SUCCEEDED: "success",
  FAILED: "danger",
  CANCELLED: "warn",
};

/** long-run.md's props: a run's view as the component shows it. */
export interface LongRunProps {
  /** The element id a patch replaces (required). */
  readonly id: string;
  /** Empty is the catalog's `kit.long_run.title`. */
  readonly title?: string;
  readonly state: LongRunState;
  /** The view's progress; a `total` of 0 is unknown. */
  readonly done?: number;
  readonly total?: number;
  readonly retrying?: boolean;
  readonly cancelRequested?: boolean;
  /** Shown for FAILED. */
  readonly errorMessage?: string;
  /** The result route (never a signed URL) and its file name. */
  readonly resultHref?: string;
  readonly resultName?: string;
  /** The path the cancel button posts to; empty when the viewer may not cancel. */
  readonly cancelAction?: string;
  /** The path of the stream that patches the component while active (stream mode). */
  readonly live?: string;
  /** Gateway mode: all four or none. */
  readonly gateway?: string;
  readonly topic?: string;
  readonly ticketUrl?: string;
  readonly refresh?: string;
  /** The push listener's: allows a plain-http loopback gateway. */
  readonly allowLoopback?: boolean;
  readonly class?: string;
}

/** long-run.md: the state, progress, failure, result and cancel button of one long-running operation. */
export function LongRun(p: LongRunProps): Html {
  const state = p.state;
  if (!Object.hasOwn(SEVERITY, state)) {
    refuse(`kit: unknown long-run state ${JSON.stringify(state)} (contract section 3 rule 5: an unknown variant or size is refused)`);
  }
  const done = p.done ?? 0;
  const total = p.total ?? 0;
  if (done < 0 || total < 0) refuse(`kit: long-run counts must not be negative (done ${done}, total ${total})`);
  const active = state === "QUEUED" || state === "RUNNING";
  const titleId = `${id(p.id)}-title`;
  const cancelRequested = p.cancelRequested === true;

  const listener: PushListenerProps | undefined = gatewayListener(
    p.id,
    p.live ?? "",
    p.gateway ?? "",
    p.topic ?? "",
    p.ticketUrl ?? "",
    p.refresh ?? "",
    p.allowLoopback === true,
  );
  const push = listener !== undefined && active ? listener : undefined;
  const live = listener === undefined && (p.live ?? "") !== "" && active ? path(p.live as string) : "";
  const cancel = (p.cancelAction ?? "") !== "" && active && !cancelRequested ? path(p.cancelAction as string) : "";
  const resultHref = p.resultHref ?? ""; // read in every state; the link is shown only for SUCCEEDED
  const result = state === "SUCCEEDED" ? resultHref : "";

  return withContext((cx) => {
    const title = (p.title ?? "") !== "" ? (p.title as string) : cx.messages.t("kit.long_run.title");
    const bar: ProgressProps =
      state === "RUNNING" && total > 0 ? { label: title, value: Math.min(done, total), max: total } : { label: title };
    const count =
      total > 0
        ? cx.messages.t("kit.long_run.count", { done: String(done), total: String(total) })
        : done > 0
          ? cx.messages.t("kit.long_run.count_unknown", { done: String(done) })
          : "";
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
        h("span", { role: "status" }, Tag({ severity: SEVERITY[state], label: cx.messages.t(STATE_KEYS[state]) })),
      ),
      active ? Progress(bar) : null,
      count !== "" ? h("p", { class: "fc-long-run-count" }, count) : null,
      state === "RUNNING" && p.retrying === true ? h("p", { class: "fc-long-run-note" }, cx.messages.t("kit.long_run.retrying")) : null,
      active && cancelRequested ? h("p", { class: "fc-long-run-note" }, cx.messages.t("kit.long_run.stopping")) : null,
      state === "FAILED"
        ? Alert({ variant: "destructive", icon: "circle-x", title: cx.messages.t("kit.long_run.failed"), description: p.errorMessage })
        : null,
      result !== "" || cancel !== ""
        ? h(
            "div",
            { class: "fc-long-run-actions" },
            result !== ""
              ? Button(
                  { variant: "outline", size: "sm", href: result, icon: "download" },
                  (p.resultName ?? "") !== "" ? (p.resultName as string) : cx.messages.t("kit.long_run.download"),
                )
              : null,
            cancel !== ""
              ? Button(
                  { variant: "outline", size: "sm", icon: "ban", attrs: { "data-action": cancel, "data-on:click": "@post(el.dataset.action, {retryMaxCount: 0})" } },
                  cx.messages.t("kit.long_run.cancel"),
                )
              : null,
          )
        : null,
    );
  });
}
