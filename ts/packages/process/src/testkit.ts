/**
 * Test helpers for Process Manager decisions. This is NOT a coordinator: it does not own instances,
 * correlation, deferral, join barriers or locks. The platform does that. It only builds requests and
 * carries a decision's outputs forward so a test can feed the next event.
 */
import type { DecisionInstance, DecisionRequest, DecisionResponse, DecisionTrigger } from "./decision.ts";

export interface TestRequestOptions {
  readonly processCode: string;
  readonly processVersion?: number;
  readonly scenarioCode?: string;
  readonly instance?: Partial<DecisionInstance>;
  readonly trigger: Partial<DecisionTrigger> & { readonly eventType: string };
}

export function decisionRequest(opts: TestRequestOptions): DecisionRequest {
  const instance: DecisionInstance = {
    id: "pmi_0TEST000000001",
    clientId: "clt_0TEST000000001",
    isNew: false,
    state: "",
    version: 1,
    correlationId: "cor_0TEST000000001",
    keys: {},
    flags: [],
    ...opts.instance,
  };
  const trigger: DecisionTrigger = { kind: "EVENT", eventId: "evn_0TEST000000001", ...opts.trigger };
  return {
    protocolVersion: 1,
    processCode: opts.processCode,
    processVersion: opts.processVersion ?? 1,
    ...(opts.scenarioCode !== undefined ? { scenarioCode: opts.scenarioCode } : {}),
    instance,
    trigger,
  };
}

/**
 * The instance as the platform would hand it to the next request after `resp` committed: the new
 * state, the new data, bound keys added, flags added. It does not fire barriers or timeouts.
 */
export function advance(instance: DecisionInstance, resp: DecisionResponse): DecisionInstance {
  if (resp.outcome !== "TRANSITION") return instance;
  return {
    ...instance,
    isNew: false,
    version: instance.version + 1,
    state: resp.nextState ?? instance.state,
    keys: { ...instance.keys, ...resp.bindKeys },
    flags: [...new Set([...instance.flags, ...(resp.setFlags ?? [])])],
    ...(resp.data !== undefined ? { data: resp.data } : {}),
  };
}
