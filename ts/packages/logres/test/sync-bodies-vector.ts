import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { noopLogger, ok } from "@seroni/core";
import { ServiceClient, noCircuitBreaker, noRetry, type HttpTransport, type TransportResponse } from "@seroni/httpclient";
import { PlatformClient, type DefinitionsCatalog } from "../src/index.ts";

/* The runner of conformance/flowcatalyst/sync-bodies.json: the requests the definition sync sends. */

type Json = Record<string, unknown>;
interface Case {
  readonly name: string;
  readonly application: Json;
  readonly definitions: Json;
  readonly expect: {
    readonly requests: readonly { readonly method: string; readonly path: string; readonly body: unknown }[];
    readonly order: readonly (readonly [string, string])[];
  };
}
export interface SyncBodiesVector {
  readonly description: string;
  readonly howToRun: string;
  readonly cases: readonly Case[];
  readonly undecided: readonly { readonly name: string; readonly question: string }[];
  readonly absentEquals: {
    readonly members: readonly { readonly resource: string; readonly member: string; readonly value: unknown }[];
    readonly query: readonly { readonly resource: string; readonly parameter: string; readonly value: string }[];
  };
}

/** What each category can declare: a member the vector adds later fails the run until this runner knows it. */
const MEMBERS: Readonly<Record<string, readonly string[]>> = {
  permissions: ["code", "description"],
  roles: ["name", "displayName", "description", "permissions", "clientManaged"],
  eventTypes: ["code", "name", "description"],
  connections: ["code", "name", "description"],
  dispatchPools: ["code", "name", "description", "concurrency", "rateLimit"],
  subscriptions: [
    "code", "name", "description", "target", "eventTypes", "connectionCode", "sharedConnection", "dispatchPoolCode", "mode",
    "maxRetries", "timeoutSeconds", "dataOnly",
  ],
  processes: ["code", "name", "description", "body", "diagramType", "tags"],
  scheduledJobs: [
    "code", "name", "description", "crons", "timezone", "payload", "concurrent", "tracksCompletion", "timeoutSeconds",
    "deliveryMaxAttempts", "targetUrl",
  ],
  docs: ["slug", "content", "title"],
};

interface Sent {
  readonly key: string;
  readonly resource: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

const resourceOf = (path: string): string => path.replace(/\/sync$/, "").split("/").at(-1) ?? "";

/** The catalog of a case, as an application declares it: a role without permissions declares an empty list. */
function catalogOf(application: string, definitions: Json): DefinitionsCatalog {
  for (const [category, items] of Object.entries(definitions)) {
    const known = MEMBERS[category];
    assert.ok(known !== undefined, `a category this runner cannot declare: ${category}`);
    for (const item of items as readonly Json[]) {
      for (const k of Object.keys(item)) assert.ok(known.includes(k), `a member this runner cannot declare: ${category}.${k}`);
    }
  }
  const roles = (definitions["roles"] as readonly Json[] | undefined)?.map((r) => ({ permissions: [], ...r }));
  return { application, ...definitions, ...(roles !== undefined ? { roles } : {}) } as unknown as DefinitionsCatalog;
}

async function run(c: Case): Promise<readonly Sent[]> {
  const { code, subscriptionTargetBaseUrl, receiversPath, handlers, ...unknown } = c.application;
  assert.deepEqual(unknown, {}, "members of the application this runner does not know");
  const sent: Sent[] = [];
  const transport: HttpTransport = {
    async send(req) {
      const url = new URL(req.url);
      const text = typeof req.body === "string" ? req.body : new TextDecoder().decode(req.body as Uint8Array);
      sent.push({ key: `${req.method} ${url.pathname}`, resource: resourceOf(url.pathname), query: url.searchParams, body: JSON.parse(text) });
      return ok<TransportResponse>({
        status: 200,
        headers: new Map<string, readonly string[]>([["content-type", ["application/json"]]]),
        body: new TextEncoder().encode(JSON.stringify({ created: 1, updated: 0, deleted: 0 })),
      });
    },
  };
  const platform = new PlatformClient({
    application: String(code),
    enabled: true,
    logger: noopLogger(),
    ...(subscriptionTargetBaseUrl !== undefined ? { subscriptionTargetBaseUrl: String(subscriptionTargetBaseUrl) } : {}),
    receiversPath: receiversPath !== undefined ? String(receiversPath) : "/fc",
    receiversEnabled: true,
    httpClient: new ServiceClient({
      name: "platform",
      baseUrl: "https://platform.example.test",
      auth: { kind: "bearer", token: () => "svc-tok" },
      retry: noRetry(),
      circuitBreaker: noCircuitBreaker(),
      transport,
    }),
  });
  const res = await platform.sync(catalogOf(String(code), c.definitions), {
    mode: "APPLY",
    hasAnyScheduledJobHandler: ((handlers as readonly string[] | undefined) ?? []).length > 0,
  });
  assert.ok(res.ok, JSON.stringify(res));
  assert.equal(res.value.ok, true, JSON.stringify(res.value));
  return sent;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The body without the members whose value equals their absence. */
function strip(v: SyncBodiesVector, resource: string, body: unknown): unknown {
  const out = structuredClone(body) as Json;
  for (const m of v.absentEquals.members) {
    const path = /^(?:([A-Za-z]+)\[\]\.)?([A-Za-z]+)$/.exec(m.member);
    assert.ok(path !== null && (m.value === false || same(m.value, [])), `absentEquals: ${m.member} is not understood`);
    if (m.resource !== resource) continue;
    const [, list, member] = path;
    const holders = list === undefined ? [out] : ((out[list] as Json[] | undefined) ?? []);
    for (const h of holders) if (member! in h && same(h[member!], m.value)) delete h[member!];
  }
  return out;
}

/** Registers the vector's cases as tests. */
export function syncBodiesSuite(v: SyncBodiesVector): void {
  describe("conformance/flowcatalyst/sync-bodies.json", () => {
    it("has cases, and a question for each undecided entry", () => {
      assert.ok(v.description !== "" && v.howToRun !== "" && v.cases.length > 0);
      assert.ok(v.absentEquals.members.length > 0 && v.absentEquals.query.length > 0);
      for (const u of v.undecided) assert.ok(u.name !== "" && u.question !== "");
    });
    for (const c of v.cases) {
      it(c.name, async () => {
        // a case without requests is real: the sync runs and sends nothing
        const sent = await run(c);
        assert.deepEqual(sent.map((s) => s.key).sort(), c.expect.requests.map((r) => `${r.method} ${r.path}`).sort());
        for (const want of c.expect.requests) {
          const got = sent.find((s) => s.key === `${want.method} ${want.path}`)!;
          assert.deepEqual(strip(v, got.resource, got.body), strip(v, got.resource, want.body), got.key);
          for (const [parameter, value] of got.query) {
            assert.ok(
              v.absentEquals.query.some((q) => q.resource === got.resource && q.parameter === parameter && q.value === value),
              `${got.key} sent ?${parameter}=${value}`,
            );
          }
        }
        for (const [first, second] of c.expect.order) {
          const at = [first, second].map((r) => sent.findIndex((s) => s.resource === r));
          if (!at.includes(-1)) assert.ok(at[0]! < at[1]!, `${first} is sent before ${second}`);
        }
      });
    }
  });
}
