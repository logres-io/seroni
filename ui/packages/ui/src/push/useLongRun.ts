// One long-running operation (a run) that stays current over push (docs/contracts/long-running-
// operations.md sections 10, 12 and 18). The read route is the truth; a push `long-run.changed` on
// the topic the run's view names is a hint to read it again. Built on useLiveRecord: the stream is
// opened first, then the run is read, a push reads again, a `reset` reads again. When the run is in a
// final state nothing can change any more, so it stops following.
//
// The package does not know an application's generated client: the application passes its own
// `getLongRun` and `cancelLongRun` calls as `load` and `cancel`, and the view is typed here.
import { computed, getCurrentScope, onScopeDispose, shallowRef, watch } from "vue";
import type { ComputedRef, ShallowRef } from "vue";
import type { PushMessage } from "@seroni/push";
import type { PushHub } from "./hub.ts";
import type { LiveStatus } from "./useLiveList.ts";
import { useLiveRecord } from "./useLiveRecord.ts";
import { versionGreater } from "./version.ts";

/** The type of the push a run writes when it changes (contract section 10). */
export const LONG_RUN_PUSH_TYPE = "long-run.changed";

/** A run's state (contract section 3.2). */
export type LongRunState = "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";

/** The states a run never leaves. */
export const FINAL_LONG_RUN_STATES: readonly LongRunState[] = ["SUCCEEDED", "FAILED", "CANCELLED"];

/** A run as the routes answer it (contract section 12.1). */
export interface LongRunView {
  readonly id: string;
  readonly kind: string;
  readonly state: LongRunState;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly updatedAt: string;
  readonly finishedAt?: string;
  readonly cancelRequested: boolean;
  /** Whether the reader may ask for the run to be stopped now (section 12.1). */
  readonly canCancel: boolean;
  readonly steps: number;
  /** Present while a failed step waits to be tried again. */
  readonly stepFailures?: number;
  readonly nextAttemptAt?: string;
  readonly progress: { readonly done: number; readonly total: number; readonly detail?: unknown };
  readonly result?: unknown;
  /** The result route's path in `href`: link it, never build it (it is never a signed URL). */
  readonly resultObject?: { readonly contentType?: string; readonly fileName?: string; readonly bytes: number; readonly href?: string };
  readonly error?: { readonly code: string; readonly message: string };
  /** The push topic of the run's changes; absent when no push is written for it. */
  readonly topic?: string;
}

export interface LongRunOptions {
  /** Reads the run: the application's `getLongRun` for one id. `signal` aborts a superseded read. */
  readonly load: (signal: AbortSignal) => Promise<LongRunView>;
  /** Asks for the run to be stopped: the application's `cancelLongRun`, answering the view. */
  readonly cancel?: () => Promise<LongRunView>;
  /**
   * The view in hand, when there is one (the `202` answer of the route that started the run): shown
   * at once, and its topic is subscribed before the first read. Without it the first read finds the
   * topic, and the run is read once more after subscribing (the contract 9.1 order).
   */
  readonly initial?: LongRunView;
  /** Default: the hub provided with `providePushHub`. */
  readonly hub?: PushHub;
}

export interface LongRun {
  /** The run as last read (or as the cancel answered it); null before the first read. */
  readonly view: Readonly<ShallowRef<LongRunView | null>>;
  /** `stopped` once the run is final (or after `stop()`). */
  readonly status: ComputedRef<LiveStatus>;
  /** Whether the run is in a final state. */
  readonly final: ComputedRef<boolean>;
  /** True while a cancel request is in flight. */
  readonly cancelling: Readonly<ShallowRef<boolean>>;
  /** The latest read failure, null after a read succeeds. The view stays as it was. */
  readonly error: Readonly<ShallowRef<unknown>>;
  /** Asks for the run to be stopped and keeps the view the answer carries. Rejects with the call's failure. */
  cancel(): Promise<void>;
  /** Reads again now. */
  reload(): Promise<void>;
  /** Stops following. Called at scope end; call it yourself outside a component. */
  stop(): void;
}

/** Whether a state is final. */
export function isFinalLongRunState(state: LongRunState): boolean {
  return FINAL_LONG_RUN_STATES.includes(state);
}

/**
 * A run's version, from what both the view and the push carry: its committed steps and its state.
 * Every push of a run follows a change that raises it: a state change to RUNNING (steps 0), a step
 * that continues (steps + 1), and the final change (a final state ranks above RUNNING at the same
 * steps, and a step that succeeds also adds one). A cancel request writes no push and does not
 * change it, which is why `cancel()` keeps the view it is answered and reads again.
 */
export function longRunVersion(steps: number, state: string): number {
  const rank = state === "QUEUED" ? 0 : state === "RUNNING" ? 1 : 2;
  return steps * 4 + rank;
}

function pushVersion(push: PushMessage, id: string | null): number | null {
  const data = push.data;
  if (push.type !== LONG_RUN_PUSH_TYPE || typeof data !== "object" || data === null || !("steps" in data) || !("state" in data)) {
    return null;
  }
  if (id !== null && (!("id" in data) || data.id !== id)) {
    return null;
  }
  const { steps, state } = data;
  return typeof steps === "number" && typeof state === "string" ? longRunVersion(steps, state) : null;
}

export function useLongRun(options: LongRunOptions): LongRun {
  const view: ShallowRef<LongRunView | null> = shallowRef<LongRunView | null>(options.initial ?? null);
  const cancelling = shallowRef(false);
  const final = computed(() => view.value !== null && isFinalLongRunState(view.value.state));

  const live = useLiveRecord<LongRunView>({
    topics: () => (view.value?.topic === undefined || view.value.topic === "" ? [] : [view.value.topic]),
    load: options.load,
    version: (v) => longRunVersion(v.steps, v.state),
    signal: (push) => pushVersion(push, view.value?.id ?? null),
    ...(options.hub === undefined ? {} : { hub: options.hub }),
  });

  // The record of useLiveRecord goes back to null when the topics change; the view keeps the last.
  const offRecord = watch(live.record, (read) => {
    if (read === null) {
      return;
    }
    const held = view.value;
    // A read never takes a final run back (a stale read that finished late).
    if (held !== null && held.id === read.id && isFinalLongRunState(held.state) && !isFinalLongRunState(read.state)) {
      return;
    }
    view.value = read;
  });
  const offFinal = watch(final, (done) => {
    if (done) {
      live.stop();
    }
  });
  if (final.value) {
    live.stop();
  }

  async function cancel(): Promise<void> {
    if (options.cancel === undefined) {
      throw new Error("useLongRun: no cancel call was given");
    }
    cancelling.value = true;
    try {
      const answered = await options.cancel();
      const held = view.value;
      if (held === null || held.id !== answered.id || !versionGreater(longRunVersion(held.steps, held.state), longRunVersion(answered.steps, answered.state))) {
        view.value = answered;
      }
      // A read that started before the request would bring the mark back unset: read again.
      if (!final.value) {
        void live.reload();
      }
    } finally {
      cancelling.value = false;
    }
  }

  function stop(): void {
    offRecord();
    offFinal();
    live.stop();
  }

  if (getCurrentScope() !== undefined) {
    onScopeDispose(stop);
  }

  const status = computed<LiveStatus>(() => live.status.value);
  return { view, status, final, cancelling, error: live.error, cancel, reload: () => live.reload(), stop };
}
