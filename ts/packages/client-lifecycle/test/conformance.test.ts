import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ClientId,
  ok,
  parseRfc3339,
  type Instant,
} from "@seroni/core";
import {
  ServiceClient,
  type HttpTransport,
  type TransportResponse,
} from "@seroni/httpclient";
import { LIFECYCLE_SUBSCRIPTION, lifecycleDefinitions } from "@seroni/logres/client-lifecycle";
import { conformancePath, readConformanceJson } from "@seroni/testing";
import {
  ANNOUNCEMENT_TYPE,
  CLIENT_LIFECYCLE_V0001_SQL,
  ClaimAnswers,
  ENDPOINT_NAME,
  EVENT_NAMES,
  PlatformLifecycleSource,
  checkPrefix,
  decide,
  dispatchVerdict,
  frameworkTables,
  httpVerdict,
  runKinds,
  type ClientState,
  type PlatformState,
  type RowFacts,
} from "../src/index.ts";

interface TransitionVectorFile {
  readonly cases: readonly {
    readonly name: string;
    readonly row: {
      readonly state: ClientState;
      readonly platformId: string;
      readonly revision: number;
      readonly platformStatus: string;
      readonly onboarded: boolean;
      readonly purgedAt?: string;
      readonly offboardingId?: string;
    } | null;
    readonly answer: {
      readonly platformId: string;
      readonly status?: string;
      readonly enabled?: boolean;
      readonly entitledAt?: string;
      readonly revision?: number;
      readonly offboarding?: {
        readonly id: string;
        readonly announcedAt: string;
        readonly offboardDate: string;
      };
    };
    readonly found: boolean;
    readonly adopt: boolean;
    readonly expect: {
      readonly change: boolean;
      readonly to: string;
      readonly event: string;
      readonly start: string;
      readonly export: boolean;
      readonly timer: boolean;
      readonly cleanup: boolean;
      readonly fresh: boolean;
      readonly failure: string;
      readonly refused: boolean;
      readonly stale: boolean;
    };
  }[];
}

interface GateVectorFile {
  readonly cases: readonly {
    readonly name: string;
    readonly state: ClientState;
    readonly openToHeld: boolean;
    readonly operator: boolean;
    readonly expect: {
      readonly http: {
        readonly status: number;
        readonly code: string;
        readonly retryAfterSeconds: number;
      };
      readonly dispatch: {
        readonly outcome: string;
        readonly delaySeconds: number;
      };
    };
  }[];
}

function mustInstant(iso: string): Instant {
  const res = parseRfc3339(iso);
  assert.ok(res.ok, `invalid test timestamp ${iso}`);
  return res.value;
}

describe("client-lifecycle conformance vectors", () => {
  it("matches every vector in conformance/client-lifecycle/transitions.json", () => {
    const vectors = readConformanceJson<TransitionVectorFile>("client-lifecycle/transitions.json");
    assert.ok(vectors.cases.length >= 30, `expected >= 30 cases, got ${vectors.cases.length}`);

    for (const tc of vectors.cases) {
      const row: RowFacts | null = tc.row
        ? {
            state: tc.row.state,
            platformId: tc.row.platformId,
            revision: tc.row.revision,
            platformStatus: tc.row.platformStatus,
            onboarded: tc.row.onboarded,
            ...(tc.row.purgedAt ? { purgedAt: mustInstant(tc.row.purgedAt) } : {}),
            ...(tc.row.offboardingId ? { offboardingId: tc.row.offboardingId } : {}),
          }
        : null;

      const answer: PlatformState = {
        platformId: tc.answer.platformId,
        status: tc.answer.status ?? "",
        enabled: tc.answer.enabled ?? false,
        ...(tc.answer.entitledAt ? { entitledAt: mustInstant(tc.answer.entitledAt) } : {}),
        ...(tc.answer.offboarding
          ? {
              offboarding: {
                id: tc.answer.offboarding.id,
                announcedAt: mustInstant(tc.answer.offboarding.announcedAt),
                offboardDate: mustInstant(tc.answer.offboarding.offboardDate),
              },
            }
          : {}),
        revision: tc.answer.revision ?? 0,
      };

      const got = decide(row, answer, tc.found, tc.adopt);
      assert.deepEqual(
        {
          change: got.change,
          to: got.to ?? "",
          event: got.event ?? "",
          start: got.start ?? "",
          export: got.export,
          timer: got.timer,
          cleanup: got.cleanup,
          fresh: got.fresh,
          failure: got.failure ?? "",
          refused: got.refused,
          stale: got.stale,
        },
        tc.expect,
        `transition vector failed: ${tc.name}`,
      );
    }
  });

  it("matches every vector in conformance/client-lifecycle/gate.json", () => {
    const vectors = readConformanceJson<GateVectorFile>("client-lifecycle/gate.json");
    assert.ok(vectors.cases.length >= 12, `expected >= 12 gate cases, got ${vectors.cases.length}`);

    for (const tc of vectors.cases) {
      const refusal = httpVerdict(tc.state, tc.operator, tc.openToHeld);
      assert.deepEqual(
        {
          status: refusal?.status ?? 0,
          code: refusal?.code ?? "",
          retryAfterSeconds: refusal?.retryAfterSeconds ?? 0,
        },
        tc.expect.http,
        `HTTP gate vector failed: ${tc.name}`,
      );

      const { admission } = dispatchVerdict(tc.state, 15 * 60 * 1000);
      const outcome =
        admission.kind === "admit"
          ? "run"
          : admission.kind === "hold"
            ? "defer"
            : admission.kind === "drop"
              ? "ack"
              : "reject";
      const delaySeconds = admission.kind === "hold" ? Math.round(admission.delayMs / 1000) : 0;
      assert.deepEqual(
        { outcome, delaySeconds },
        tc.expect.dispatch,
        `Dispatch gate vector failed: ${tc.name}`,
      );
    }
  });

  it("keeps V0001__create_client_lifecycle.sql byte-for-byte identical to Go and Rust", () => {
    const repoRoot = path.resolve(conformancePath("."), "..");
    const goSql = readFileSync(
      path.join(repoRoot, "go/clientlifecycle/migrations/V0001__create_client_lifecycle.sql"),
      "utf8",
    );
    const rustSql = readFileSync(
      path.join(
        repoRoot,
        "rust/crates/seroni-client-lifecycle/migrations/V0001__create_client_lifecycle.sql",
      ),
      "utf8",
    );
    assert.equal(CLIENT_LIFECYCLE_V0001_SQL, goSql);
    assert.equal(CLIENT_LIFECYCLE_V0001_SQL, rustSql);
  });

  it("exposes contract framework tables, definitions, run kinds, and purge prefix rules", () => {
    assert.deepEqual(frameworkTables(), [
      "fw_long_runs",
      "fw_client_settings",
      "fw_feature_flag_overrides",
      "fw_document_links",
      "fw_idempotency_keys",
    ]);
    assert.deepEqual(runKinds(), ["client-lifecycle", "client-export"]);

    const defs = lifecycleDefinitions("orders", "/fc/");
    assert.equal(defs.subscription.code, LIFECYCLE_SUBSCRIPTION);
    assert.equal(defs.subscription.target, `/fc/dispatch/${ENDPOINT_NAME}`);
    assert.deepEqual(defs.subscription.eventTypes, [ANNOUNCEMENT_TYPE]);
    assert.equal(defs.eventTypes.length, EVENT_NAMES.length);
    assert.equal(defs.eventTypes.length, 14);
    assert.equal(defs.eventTypes[0]?.code, "orders:lifecycle:client:onboarding-started");

    const c1 = ClientId.of("c1");
    assert.equal(checkPrefix("clients/c1/", c1), null);
    assert.equal(checkPrefix("c1/files/", c1), null);
    assert.ok(checkPrefix("", c1) !== null);
    assert.ok(checkPrefix("clients/c1", c1) !== null);
    assert.ok(checkPrefix("clients/c10/", c1) !== null);
    assert.ok(checkPrefix("clients/other/", c1) !== null);
  });

  it("implements section 18a HTTP wire protocol in PlatformLifecycleSource", async () => {
    const requests: { method: string; url: string; body?: string }[] = [];
    const responses = new Map<string, { status: number; body: unknown }>();

    const transport: HttpTransport = {
      async send(req) {
        const bodyStr = req.body ? new TextDecoder().decode(req.body) : undefined;
        requests.push({ method: req.method, url: req.url, ...(bodyStr ? { body: bodyStr } : {}) });
        const pathOnly = new URL(req.url).pathname;
        const entry = responses.get(`${req.method} ${pathOnly}`);
        if (!entry) {
          const resp: TransportResponse = {
            status: 404,
            headers: new Map(),
            body: new TextEncoder().encode(JSON.stringify({ code: "NOT_FOUND" })),
          };
          return ok(resp);
        }
        return ok({
          status: entry.status,
          headers: new Map([["content-type", ["application/json"]]]),
          body: new TextEncoder().encode(JSON.stringify(entry.body)),
        });
      },
    };

    const httpClient = new ServiceClient({
      name: "platform",
      baseUrl: "https://platform.test",
      transport,
    });
    const source = new PlatformLifecycleSource({ application: "orders", httpClient });

    responses.set("GET /api/applications/orders/client-states", {
      status: 200,
      body: {
        items: [
          {
            clientId: "clt_0000000000001",
            identifier: "acme",
            status: "ACTIVE",
            enabled: true,
            entitledAt: "2026-01-01T00:00:00Z",
            revision: 3,
          },
        ],
      },
    });
    const listRes = await source.list();
    assert.ok(listRes.ok);
    assert.equal(listRes.value.length, 1);
    assert.equal(listRes.value[0]?.client, ClientId.of("acme"));
    assert.equal(listRes.value[0]?.platformId, "clt_0000000000001");
    assert.equal(listRes.value[0]?.revision, 3);

    responses.set("GET /api/applications/orders/client-states/clt_missing", {
      status: 404,
      body: { code: "CLIENT_STATE_NOT_FOUND", message: "not found" },
    });
    const missingRes = await source.one("clt_missing");
    assert.ok(missingRes.ok);
    assert.equal(missingRes.value, undefined);

    responses.set("GET /api/applications/orders/client-states/clt_bad_status", {
      status: 200,
      body: {
        clientId: "clt_bad_status",
        identifier: "acme",
        status: "ARCHIVED",
        enabled: true,
        revision: 1,
      },
    });
    const badStatusRes = await source.one("clt_bad_status");
    assert.ok(!badStatusRes.ok);
    assert.equal(badStatusRes.error.kind, "protocol");

    responses.set("POST /api/applications/orders/client-offboardings/cof_1/claim", {
      status: 200,
      body: { result: "ACCEPTED", claimedAt: "2026-12-04T10:00:00Z" },
    });
    const claimRes = await source.claim("cof_1");
    assert.ok(claimRes.ok);
    assert.equal(claimRes.value, ClaimAnswers.ACCEPTED);

    responses.set("POST /api/applications/orders/client-offboardings/cof_1/report", {
      status: 200,
      body: { reportedAt: "2026-12-04T12:00:00Z" },
    });
    const repRes = await source.report("cof_1", {
      purgeStartedAt: mustInstant("2026-12-04T11:00:00Z"),
      keyDestroyedAt: mustInstant("2026-12-04T11:05:00Z"),
      purgedAt: mustInstant("2026-12-04T11:30:00Z"),
      noCopyAfter: mustInstant("2027-01-03T11:30:00Z"),
    });
    assert.ok(repRes.ok);
    assert.equal(repRes.value, mustInstant("2026-12-04T12:00:00Z"));

    const reportReq = requests.find((r) => r.url.endsWith("/cof_1/report"));
    assert.ok(reportReq?.body);
    const parsedReportBody = JSON.parse(reportReq.body) as Record<string, unknown>;
    assert.equal(parsedReportBody["purgeStartedAt"], "2026-12-04T11:00:00Z");
    assert.equal(parsedReportBody["keyDestroyedAt"], "2026-12-04T11:05:00Z");
    assert.equal(parsedReportBody["purgedAt"], "2026-12-04T11:30:00Z");
    assert.equal(parsedReportBody["noCopyAfter"], "2027-01-03T11:30:00Z");
  });
});
