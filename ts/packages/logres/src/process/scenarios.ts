import { err, ok, type Result } from "@seroni/core";
import type { PlatformError } from "../platform-http.ts";
import type { PlatformClient } from "../platform.ts";

/** A Scenario an application declares: a named slot clients can fill with a flow (contract section 3.1). */
export interface ProcessScenario {
  readonly code: string;
  readonly name: string;
  readonly description?: string;
  readonly inputEventTypes: readonly string[];
  readonly allowedDispatchCodes: readonly string[];
  readonly defaultManagerCode?: string;
}

export type CandidateScope = "DEFAULT" | "SHARED" | "CLIENT_CUSTOM";

/** One flow a client may pick for a Scenario. */
export interface ScenarioCandidate {
  readonly managerId: string;
  readonly managerCode: string;
  readonly name: string;
  readonly description?: string;
  readonly ownerApplication: string;
  readonly ownerApplicationType: string;
  readonly executorKind: string;
  readonly scope: string;
  readonly liveVersion: number;
  readonly active: boolean;
  readonly mermaid: string;
}

/** Instances still running on a flow the client has switched away from. */
export interface ScenarioDrainingCount {
  readonly managerId: string;
  readonly managerCode: string;
  readonly activeInstances: number;
}

export interface ScenarioCandidates {
  readonly scenario: ProcessScenario;
  readonly clientId: string;
  readonly activeManagerId?: string;
  readonly activeManagerCode?: string;
  readonly isDefault: boolean;
  readonly boundBy?: string;
  readonly boundAt?: string;
  readonly draining: readonly ScenarioDrainingCount[];
  readonly candidates: readonly ScenarioCandidate[];
}

function rec(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function s(o: Record<string, unknown>, k: string): string {
  const v = o[k];
  return typeof v === "string" ? v : "";
}
function opt(o: Record<string, unknown>, k: string): string | undefined {
  const v = s(o, k);
  return v === "" ? undefined : v;
}
function n(o: Record<string, unknown>, k: string): number {
  const v = o[k];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function list(o: Record<string, unknown>, k: string): unknown[] {
  const v = o[k];
  return Array.isArray(v) ? v : [];
}
function strings(o: Record<string, unknown>, k: string): string[] {
  return list(o, k).filter((x): x is string => typeof x === "string");
}

function parseScenario(raw: unknown): ProcessScenario {
  const o = rec(raw);
  const description = opt(o, "description");
  const defaultManagerCode = opt(o, "defaultManagerCode");
  return {
    code: s(o, "code"),
    name: s(o, "name"),
    ...(description !== undefined ? { description } : {}),
    inputEventTypes: strings(o, "inputEventTypes"),
    allowedDispatchCodes: strings(o, "allowedDispatchCodes"),
    ...(defaultManagerCode !== undefined ? { defaultManagerCode } : {}),
  };
}

export function parseScenarioCandidates(raw: unknown): ScenarioCandidates {
  const o = rec(raw);
  const activeManagerId = opt(o, "activeManagerId");
  const activeManagerCode = opt(o, "activeManagerCode");
  const boundBy = opt(o, "boundBy");
  const boundAt = opt(o, "boundAt");
  return {
    scenario: parseScenario(o["scenario"]),
    clientId: s(o, "clientId"),
    ...(activeManagerId !== undefined ? { activeManagerId } : {}),
    ...(activeManagerCode !== undefined ? { activeManagerCode } : {}),
    isDefault: o["isDefault"] === true,
    ...(boundBy !== undefined ? { boundBy } : {}),
    ...(boundAt !== undefined ? { boundAt } : {}),
    draining: list(o, "draining").map((d) => {
      const x = rec(d);
      return { managerId: s(x, "managerId"), managerCode: s(x, "managerCode"), activeInstances: n(x, "activeInstances") };
    }),
    candidates: list(o, "candidates").map((c) => {
      const x = rec(c);
      const description = opt(x, "description");
      return {
        managerId: s(x, "managerId"),
        managerCode: s(x, "managerCode"),
        name: s(x, "name"),
        ...(description !== undefined ? { description } : {}),
        ownerApplication: s(x, "ownerApplication"),
        ownerApplicationType: s(x, "ownerApplicationType"),
        executorKind: s(x, "executorKind"),
        scope: s(x, "scope"),
        liveVersion: n(x, "liveVersion"),
        active: x["active"] === true,
        mermaid: s(x, "mermaid"),
      };
    }),
  };
}

/** Calls the platform's Scenario and client-binding APIs with the platform client's service identity. */
export class ProcessManagerClient {
  readonly #platform: PlatformClient;

  constructor(platform: PlatformClient) {
    this.#platform = platform;
  }

  /** `POST /api/applications/{appCode}/process-scenarios/sync` */
  async syncScenarios(
    appCode: string,
    scenarios: readonly ProcessScenario[],
  ): Promise<Result<void, PlatformError>> {
    const res = await this.#platform.exchange("POST", "/api/applications/{appCode}/process-scenarios/sync", {
      pathParams: { appCode },
      json: { scenarios },
    });
    return res.ok ? ok(undefined) : err(res.error);
  }

  /** Every flow `clientId` may pick for the Scenario, with the active binding and draining counts. */
  async listCandidates(
    scenarioCode: string,
    clientId: string,
  ): Promise<Result<ScenarioCandidates, PlatformError>> {
    const res = await this.#platform.exchange("GET", "/api/process-managers/scenarios/{scenarioCode}/candidates", {
      pathParams: { scenarioCode },
      query: { clientId },
    });
    return res.ok ? ok(parseScenarioCandidates(res.value)) : err(res.error);
  }

  /** `PUT /api/clients/{clientId}/process-scenarios/{scenarioCode}`: new instances start on `managerCode`. */
  async setScenarioBinding(
    clientId: string,
    scenarioCode: string,
    managerCode: string,
  ): Promise<Result<void, PlatformError>> {
    const res = await this.#platform.exchange("PUT", "/api/clients/{clientId}/process-scenarios/{scenarioCode}", {
      pathParams: { clientId, scenarioCode },
      json: { managerCode },
    });
    return res.ok ? ok(undefined) : err(res.error);
  }

  /** Back to the Scenario's default flow. */
  async clearScenarioBinding(clientId: string, scenarioCode: string): Promise<Result<void, PlatformError>> {
    const res = await this.#platform.exchange("DELETE", "/api/clients/{clientId}/process-scenarios/{scenarioCode}", {
      pathParams: { clientId, scenarioCode },
    });
    return res.ok ? ok(undefined) : err(res.error);
  }
}
