import {
  err,
  formatRfc3339,
  instantToMillis,
  ok,
  type ClientId,
  type Instant,
  type Result,
} from "@seroni/core";
import type { JsonObject } from "@seroni/usecase";
import { PLATFORM_ACTIVE, PLATFORM_GONE, type PlatformState } from "./source.ts";

/** Where a client is in this application (`docs/contracts/tenant-lifecycle.md` §5). */
export const ClientStates = {
  ONBOARDING: "ONBOARDING",
  ACTIVE: "ACTIVE",
  SUSPENDED: "SUSPENDED",
  OFFBOARDING: "OFFBOARDING",
  PURGING: "PURGING",
  PURGED: "PURGED",
} as const;

export type ClientState = (typeof ClientStates)[keyof typeof ClientStates];

/** All six lifecycle states in canonical order. */
export const ALL_CLIENT_STATES: readonly ClientState[] = [
  ClientStates.ONBOARDING,
  ClientStates.ACTIVE,
  ClientStates.SUSPENDED,
  ClientStates.OFFBOARDING,
  ClientStates.PURGING,
  ClientStates.PURGED,
];

export function parseClientState(raw: string): Result<ClientState, string> {
  switch (raw) {
    case "ONBOARDING":
    case "ACTIVE":
    case "SUSPENDED":
    case "OFFBOARDING":
    case "PURGING":
    case "PURGED":
      return ok(raw);
    default:
      return err(`unknown client lifecycle state '${raw}'`);
  }
}

/** Transition name for onboarding hooks. */
export const TRANSITION_ONBOARD = "onboard";
/** Transition name for suspension hooks. */
export const TRANSITION_SUSPEND = "suspend";
/** Transition name for resume hooks. */
export const TRANSITION_RESUME = "resume";
/** Transition name for purge hooks. */
export const TRANSITION_PURGE = "purge";

export type TransitionName =
  | typeof TRANSITION_ONBOARD
  | typeof TRANSITION_SUSPEND
  | typeof TRANSITION_RESUME
  | typeof TRANSITION_PURGE;

/** Recorded when the platform no longer knows a client without an announced offboarding. */
export const FAILURE_GONE_WITHOUT_OFFBOARDING = "GONE_WITHOUT_OFFBOARDING";
/** Recorded/logged when the platform gives a known client code to another platform id before purge. */
export const FAILURE_IDENTIFIER_REUSED = "IDENTIFIER_REUSED";
/** Recorded when an offboarding date would start purging earlier than `client-lifecycle.min-wait`. */
export const FAILURE_DATE_TOO_NEAR = "DATE_TOO_NEAR";
/** Recorded when `purge_at` is reached and the offboarding export has not succeeded. */
export const FAILURE_EXPORT_NOT_DONE = "EXPORT_NOT_DONE";
/** Recorded when the platform refuses the offboarding claim. */
export const FAILURE_CLAIM_REFUSED = "CLAIM_REFUSED";

/** Last segments of every lifecycle event type (`{application}:lifecycle:client:{what}`). */
export const EVENT_NAMES = [
  "onboarding-started",
  "onboarded",
  "suspended",
  "resumed",
  "offboarding-started",
  "offboarding-cancelled",
  "export-started",
  "exported",
  "purge-date-confirmed",
  "purge-forced",
  "purge-started",
  "purged",
  "transition-failed",
  "transition-started",
] as const;

export type LifecycleEventName = (typeof EVENT_NAMES)[number];

/** Formats a lifecycle event type code: `{application}:lifecycle:client:{what}`. */
export function eventType(application: string, what: string): string {
  return `${application}:lifecycle:client:${what}`;
}

/** A client's row in `fw_clients` (`docs/contracts/tenant-lifecycle.md` §4.1). */
export interface Client {
  /** Client code (platform identifier). */
  readonly code: ClientId;
  /** Platform id (`clt_...`, empty for static clients named in code). */
  readonly platformId: string;
  /** Current lifecycle state. */
  readonly state: ClientState;
  /** Whether the platform last said this application is enabled for the client. */
  readonly platformEntitled: boolean;
  /** What the platform last said: `ACTIVE`, `SUSPENDED`, `INACTIVE`, or `GONE`. */
  readonly platformStatus: string;
  /** Revision of the last applied platform answer. */
  readonly platformRevision: number;
  /** When a platform answer was last applied or confirmed. */
  readonly platformCheckedAt: Instant;
  /** When the row was first inserted. */
  readonly firstSeenAt: Instant;
  /** When onboarding hooks finished. */
  readonly onboardedAt?: Instant | undefined;
  /** Last suspension instant. */
  readonly suspendedAt?: Instant | undefined;
  /** Last resume instant. */
  readonly resumedAt?: Instant | undefined;
  /** Open offboarding id (`cof_...`). */
  readonly offboardingId?: string | undefined;
  /** When the platform announced the offboarding. */
  readonly offboardingAnnouncedAt?: Instant | undefined;
  /** Platform offboarding deadline date. */
  readonly offboardDate?: Instant | undefined;
  /** When the purge starts. */
  readonly purgeAt?: Instant | undefined;
  /** Operator principal who confirmed a near date. */
  readonly dateConfirmedBy?: string | undefined;
  /** When the offboarding export succeeded. */
  readonly exportedAt?: Instant | undefined;
  /** Run id of the offboarding export. */
  readonly exportRunId?: string | undefined;
  /** Latest export run id of any kind (`GET {base}/client-export`). */
  readonly latestExportRunId?: string | undefined;
  /** Operator principal who forced a purge without an export. */
  readonly purgeForcedBy?: string | undefined;
  /** When `PURGING` started. */
  readonly purgeStartedAt?: Instant | undefined;
  /** When the client's data key was destroyed. */
  readonly keyDestroyedAt?: Instant | undefined;
  /** When `PURGED` completed. */
  readonly purgedAt?: Instant | undefined;
  /** Long-run id of the transition currently under way. */
  readonly runId?: string | undefined;
  /** Transition name of `runId` (`onboard`, `suspend`, `resume`, `purge`). */
  readonly runTransition?: string | undefined;
  /** Transition waiting for `runId` to end. */
  readonly pendingTransition?: string | undefined;
  /** Failure code of the last failure (never a message). */
  readonly failureCode?: string | undefined;
  /** When the last failure was recorded. */
  readonly failureAt?: Instant | undefined;
  /** Number of consecutive transition failures. */
  readonly failures: number;
  /** Row creation timestamp. */
  readonly createdAt: Instant;
  /** Row last update timestamp. */
  readonly updatedAt: Instant;
}

/** Reports whether what the platform last said is "serve". */
export function clientServes(c: Client): boolean {
  return c.platformEntitled && c.platformStatus === PLATFORM_ACTIVE;
}

/** Subset of a `fw_clients` row read by the pure transition table {@link decide}. */
export interface RowFacts {
  readonly state: ClientState;
  readonly platformId: string;
  readonly revision: number;
  readonly platformStatus: string;
  readonly onboarded: boolean;
  readonly purgedAt?: Instant;
  readonly offboardingId?: string;
}

/** Projects the row fields inspected by {@link decide}. */
export function clientFacts(c: Client): RowFacts {
  return {
    state: c.state,
    platformId: c.platformId,
    revision: c.platformRevision,
    platformStatus: c.platformStatus,
    onboarded: c.onboardedAt !== undefined,
    ...(c.purgedAt !== undefined ? { purgedAt: c.purgedAt } : {}),
    ...(c.offboardingId !== undefined ? { offboardingId: c.offboardingId } : {}),
  };
}

/**
 * Pure outcome of applying one platform answer to a registry row (fixed by
 * `conformance/client-lifecycle/transitions.json`).
 */
export interface TransitionDecision {
  readonly change: boolean;
  readonly to?: ClientState;
  readonly event?: LifecycleEventName;
  readonly start?: TransitionName;
  readonly export: boolean;
  readonly timer: boolean;
  readonly cleanup: boolean;
  readonly fresh: boolean;
  readonly failure?: string;
  readonly refused: boolean;
  readonly stale: boolean;
}

function defaultDecision(overrides: Partial<TransitionDecision> = {}): TransitionDecision {
  return {
    change: overrides.change ?? false,
    ...(overrides.to !== undefined ? { to: overrides.to } : {}),
    ...(overrides.event !== undefined ? { event: overrides.event } : {}),
    ...(overrides.start !== undefined ? { start: overrides.start } : {}),
    export: overrides.export ?? false,
    timer: overrides.timer ?? false,
    cleanup: overrides.cleanup ?? false,
    fresh: overrides.fresh ?? false,
    ...(overrides.failure !== undefined ? { failure: overrides.failure } : {}),
    refused: overrides.refused ?? false,
    stale: overrides.stale ?? false,
  };
}

type Verdict = "hold" | "serve" | "offboard";

function verdictOf(answer: PlatformState, found: boolean): Verdict {
  if (!found) return "hold";
  if (answer.offboarding !== undefined) return "offboard";
  if (answer.enabled && answer.status === PLATFORM_ACTIVE) return "serve";
  return "hold";
}

function isEntitledAfter(entitledAt: Instant | undefined, purgedAt: Instant | undefined): boolean {
  if (entitledAt === undefined) return false;
  if (purgedAt === undefined) return true;
  return instantToMillis(entitledAt) > instantToMillis(purgedAt);
}

/**
 * Evaluates the client lifecycle transition table (`docs/contracts/tenant-lifecycle.md` §5),
 * verified against all vectors in `conformance/client-lifecycle/transitions.json`.
 */
export function decide(
  row: RowFacts | null | undefined,
  answer: PlatformState,
  found: boolean,
  adopt: boolean,
): TransitionDecision {
  const verdict = verdictOf(answer, found);

  if (row === null || row === undefined) {
    switch (verdict) {
      case "serve":
        return defaultDecision({
          change: true,
          to: adopt ? ClientStates.ACTIVE : ClientStates.ONBOARDING,
          event: "onboarding-started",
          start: TRANSITION_ONBOARD,
        });
      case "offboard":
        return defaultDecision({
          change: true,
          to: ClientStates.OFFBOARDING,
          event: "offboarding-started",
          export: true,
          timer: true,
        });
      case "hold":
        return defaultDecision({ stale: true });
    }
  }

  if (found && row.platformId !== answer.platformId) {
    if (
      row.state === ClientStates.PURGED &&
      verdict === "serve" &&
      isEntitledAfter(answer.entitledAt, row.purgedAt)
    ) {
      return defaultDecision({
        change: true,
        to: ClientStates.ONBOARDING,
        event: "onboarding-started",
        start: TRANSITION_ONBOARD,
        fresh: true,
      });
    }
    return defaultDecision({
      refused: true,
      failure: FAILURE_IDENTIFIER_REUSED,
    });
  }

  if (found && !isNewer(answer.revision, row.revision, row.platformStatus)) {
    return defaultDecision({ stale: true });
  }

  if (!found && row.platformStatus === PLATFORM_GONE) {
    return defaultDecision({ stale: true });
  }

  const enterOffboarding = (cleanup = false): TransitionDecision =>
    defaultDecision({
      change: true,
      to: ClientStates.OFFBOARDING,
      event: "offboarding-started",
      export: true,
      timer: true,
      cleanup,
    });

  switch (row.state) {
    case ClientStates.ONBOARDING:
      if (verdict === "offboard") {
        return enterOffboarding();
      }
      break;
    case ClientStates.ACTIVE:
      if (verdict === "offboard") {
        return enterOffboarding();
      }
      if (verdict === "hold") {
        return defaultDecision({
          change: true,
          to: ClientStates.SUSPENDED,
          event: "suspended",
          start: TRANSITION_SUSPEND,
          ...(!found ? { failure: FAILURE_GONE_WITHOUT_OFFBOARDING } : {}),
        });
      }
      break;
    case ClientStates.SUSPENDED:
      if (verdict === "offboard") {
        return enterOffboarding();
      }
      if (verdict === "serve") {
        return defaultDecision({
          change: true,
          to: ClientStates.ACTIVE,
          event: "resumed",
          start: TRANSITION_RESUME,
        });
      }
      break;
    case ClientStates.OFFBOARDING:
      if (!found) {
        // Platform refuses deleting a client while an offboarding is open; claim decides.
      } else if (verdict === "offboard") {
        const newId = answer.offboarding?.id;
        if (newId !== row.offboardingId) {
          return enterOffboarding(true);
        }
      } else {
        const to: ClientState = !row.onboarded
          ? ClientStates.ONBOARDING
          : verdict === "serve"
            ? ClientStates.ACTIVE
            : ClientStates.SUSPENDED;
        return defaultDecision({
          change: true,
          to,
          event: "offboarding-cancelled",
          ...(to === ClientStates.ONBOARDING ? { start: TRANSITION_ONBOARD } : {}),
          cleanup: true,
        });
      }
      break;
    case ClientStates.PURGED:
      if (verdict === "serve" && isEntitledAfter(answer.entitledAt, row.purgedAt)) {
        return defaultDecision({
          change: true,
          to: ClientStates.ONBOARDING,
          event: "onboarding-started",
          start: TRANSITION_ONBOARD,
          fresh: true,
        });
      }
      break;
    case ClientStates.PURGING:
      break;
  }

  const recordGone =
    !found &&
    row.state !== ClientStates.PURGED &&
    row.state !== ClientStates.PURGING &&
    row.state !== ClientStates.OFFBOARDING;

  return defaultDecision(recordGone ? { failure: FAILURE_GONE_WITHOUT_OFFBOARDING } : {});
}

/**
 * Payload of a lifecycle event `{application}:lifecycle:client:{what}` (contract §10).
 * Carries codes, ids, states, and instants only — never names, reasons, or row counts.
 */
export interface LifecycleEvent {
  readonly kind: LifecycleEventName;
  readonly client: string;
  readonly platformId?: string;
  readonly state: ClientState;
  readonly from?: ClientState;
  readonly offboardingId?: string;
  readonly offboardDate?: Instant;
  readonly purgeAt?: Instant;
  readonly transition?: string;
  readonly runId?: string;
  readonly exportRunId?: string;
  readonly proofId?: string;
  readonly failureCode?: string;
  readonly at: Instant;
}

export function lifecycleEventFromClient(
  what: LifecycleEventName,
  client: Client,
  from: ClientState | undefined,
  now: Instant,
  extra?: {
    readonly exportRunId?: string;
    readonly proofId?: string;
    readonly failureCode?: string;
    readonly transition?: string;
  },
): LifecycleEvent {
  const transition = extra?.transition ?? client.runTransition;
  const exportRunId = extra?.exportRunId ?? client.latestExportRunId;
  return {
    kind: what,
    client: client.code,
    ...(client.platformId.length > 0 ? { platformId: client.platformId } : {}),
    state: client.state,
    ...(from !== undefined ? { from } : {}),
    ...(client.offboardingId !== undefined ? { offboardingId: client.offboardingId } : {}),
    ...(client.offboardDate !== undefined ? { offboardDate: client.offboardDate } : {}),
    ...(client.purgeAt !== undefined ? { purgeAt: client.purgeAt } : {}),
    ...(transition !== undefined ? { transition } : {}),
    ...(client.runId !== undefined ? { runId: client.runId } : {}),
    ...(exportRunId !== undefined ? { exportRunId } : {}),
    ...(extra?.proofId !== undefined ? { proofId: extra.proofId } : {}),
    ...(extra?.failureCode !== undefined ? { failureCode: extra.failureCode } : {}),
    at: now,
  };
}

export function serializeLifecycleEventData(ev: LifecycleEvent): JsonObject {
  const data: Record<string, string> = {
    client: ev.client,
    ...(ev.platformId !== undefined ? { platformId: ev.platformId } : {}),
    state: ev.state,
    ...(ev.from !== undefined ? { from: ev.from } : {}),
    ...(ev.offboardingId !== undefined ? { offboardingId: ev.offboardingId } : {}),
    ...(ev.offboardDate !== undefined ? { offboardDate: formatRfc3339(ev.offboardDate) } : {}),
    ...(ev.purgeAt !== undefined ? { purgeAt: formatRfc3339(ev.purgeAt) } : {}),
    ...(ev.transition !== undefined ? { transition: ev.transition } : {}),
    ...(ev.runId !== undefined ? { runId: ev.runId } : {}),
    ...(ev.exportRunId !== undefined ? { exportRunId: ev.exportRunId } : {}),
    ...(ev.proofId !== undefined ? { proofId: ev.proofId } : {}),
    ...(ev.failureCode !== undefined ? { failureCode: ev.failureCode } : {}),
    at: formatRfc3339(ev.at),
  };
  return data;
}

/**
 * Whether the platform's answer says more than the row does. The same revision does so only for a client recorded as gone: the
 * platform knows it again, and raises no revision for that.
 */
export function isNewer(revision: number, known: number, platformStatus: string): boolean {
  return revision > known || (revision === known && platformStatus === PLATFORM_GONE);
}
