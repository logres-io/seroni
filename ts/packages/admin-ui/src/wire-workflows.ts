/**
 * The wire of the workflows operations (admin contract section 10; Go `wfRunView` and its neighbours in
 * `workflows.go`): structural copies of the server's schemas, read with the shared {@link Reader}.
 */
import type { Reader } from "./wire.ts";

export interface WfWaitView {
  readonly token: string;
  readonly stateName: string;
  readonly waiting: boolean;
  readonly timeoutAt: string;
  readonly assigneeRole: string;
  readonly assigneePrincipal: string;
  readonly label: string;
  readonly createdAt: string;
}

export function readWfWait(r: Reader): WfWaitView {
  return {
    token: r.str("token"),
    stateName: r.str("stateName"),
    waiting: r.bool("waiting"),
    timeoutAt: r.str("timeoutAt"),
    assigneeRole: r.str("assigneeRole"),
    assigneePrincipal: r.str("assigneePrincipal"),
    label: r.str("label"),
    createdAt: r.str("createdAt"),
  };
}

export interface WfRunView {
  readonly id: string;
  readonly clientId: string;
  readonly workflow: string;
  readonly version: number;
  readonly state: string;
  readonly currentState: string;
  readonly stage: string;
  readonly startedBy: string;
  readonly correlationId: string;
  readonly transitions: number;
  readonly stateAttempts: number;
  readonly wakeAt: string;
  readonly createdAt: string;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string;
  readonly cancelRequested: boolean;
  readonly cancelReason: string;
  readonly purged: boolean;
  readonly errorCode: string;
  readonly errorStep: string;
  readonly errorMessage: string;
  /** Attribute name to value: a map, because the names come from the wire. */
  readonly attributes: ReadonlyMap<string, string>;
  readonly activeWaits: readonly WfWaitView[];
}

export function readWfRun(r: Reader): WfRunView {
  return {
    id: r.str("id"),
    clientId: r.str("clientId"),
    workflow: r.str("workflow"),
    version: r.int("version"),
    state: r.str("state"),
    currentState: r.str("currentState"),
    stage: r.str("stage"),
    startedBy: r.str("startedBy"),
    correlationId: r.str("correlationId"),
    transitions: r.int("transitions"),
    stateAttempts: r.int("stateAttempts"),
    wakeAt: r.str("wakeAt"),
    createdAt: r.str("createdAt"),
    startedAt: r.str("startedAt"),
    updatedAt: r.str("updatedAt"),
    finishedAt: r.str("finishedAt"),
    cancelRequested: r.bool("cancelRequested"),
    cancelReason: r.str("cancelReason"),
    purged: r.bool("purged"),
    errorCode: r.str("errorCode"),
    errorStep: r.str("errorStep"),
    errorMessage: r.str("errorMessage"),
    attributes: r.stringMap("attributes"),
    activeWaits: r.objects("activeWaits", readWfWait),
  };
}

export interface WfTransitionView {
  readonly seq: number;
  readonly stateName: string;
  readonly stateKind: string;
  readonly outcome: string;
  readonly nextState: string;
  readonly signalToken: string;
  readonly attempts: number;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly actorId: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number;
}

export function readWfTransition(r: Reader): WfTransitionView {
  return {
    seq: r.int("seq"),
    stateName: r.str("stateName"),
    stateKind: r.str("stateKind"),
    outcome: r.str("outcome"),
    nextState: r.str("nextState"),
    signalToken: r.str("signalToken"),
    attempts: r.int("attempts"),
    errorCode: r.str("errorCode"),
    errorMessage: r.str("errorMessage"),
    actorId: r.str("actorId"),
    startedAt: r.str("startedAt"),
    finishedAt: r.str("finishedAt"),
    durationMs: r.int("durationMs"),
  };
}

export interface WfDetailView {
  readonly run: WfRunView;
  readonly transitions: readonly WfTransitionView[];
  readonly mermaid: string;
}

export function readWfDetail(r: Reader): WfDetailView {
  return {
    run: r.object("run", readWfRun),
    transitions: r.objects("transitions", readWfTransition),
    mermaid: r.str("mermaid"),
  };
}

/** The sensitive parts of a run, each as the JSON value that came (`undefined` or `null` when there is none). */
export interface WfPayloadView {
  readonly runId: string;
  readonly purged: boolean;
  readonly input: unknown;
  readonly data: unknown;
  readonly pinnedFlags: unknown;
  readonly output: unknown;
}

export function readWfPayload(r: Reader): WfPayloadView {
  return {
    runId: r.str("runId"),
    purged: r.bool("purged"),
    input: r.json("input"),
    data: r.json("data"),
    pinnedFlags: r.json("pinnedFlags"),
    output: r.json("output"),
  };
}
