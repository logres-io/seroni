import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { App, formatStartupError, memoryEnvironment, memoryFileSystem, noopLogger, ok } from "@seroni/core";
import type { HttpTransport, TransportResponse } from "@seroni/httpclient";
import { FlowCatalystModule, type DefinitionsCatalog } from "@seroni/logres";
import { FakeClock } from "@seroni/testing";

/*
 * What the sync sends (flowcatalyst contract section 2, ruled 2026-12-17), through the module as an
 * application runs it: nothing for a category with no items, no request at all when nothing would
 * be sent (not even the token), items in declaration order.
 */

// .env.local, which is where secrets go
const DOTENV = [
  "LOGRES_BASE_URL=https://platform.example.test",
  "LOGRES_APPLICATION=orders",
  "LOGRES_CLIENT_ID=orders-sa",
  "LOGRES_CLIENT_SECRET=client-secret-x",
  "LOGRES_RECEIVERS_SIGNING_SECRET=signing-secret-x",
  "",
].join("\n");

interface Seen {
  readonly key: string;
  readonly body: unknown;
}

async function syncOf(definitions: Omit<DefinitionsCatalog, "application">): Promise<{ readonly code: number; readonly seen: readonly Seen[] }> {
  const app = App.declare({
    name: "synctest",
    fs: memoryFileSystem({ ".env.local": DOTENV }),
    env: memoryEnvironment({ APP_ENV: "test" }),
    logger: noopLogger(),
    clock: FakeClock.atIso("2026-12-17T10:00:00Z"),
  });
  const mod = app.module(FlowCatalystModule);
  const configured = await app.configure();
  if (!configured.ok) assert.fail(formatStartupError(configured.error));
  const seen: Seen[] = [];
  const transport: HttpTransport = {
    async send(req) {
      const text = req.body === undefined ? "" : typeof req.body === "string" ? req.body : new TextDecoder().decode(req.body as Uint8Array);
      const path = new URL(req.url).pathname;
      seen.push({ key: `${req.method} ${path}`, body: path.endsWith("/sync") ? JSON.parse(text) : undefined });
      const body = path.endsWith("/oauth/token") ? { access_token: "t", expires_in: 3600, token_type: "Bearer" } : { created: 1 };
      return ok<TransportResponse>({
        status: 200,
        headers: new Map([["content-type", ["application/json"]]]),
        body: new TextEncoder().encode(JSON.stringify(body)),
      });
    },
  };
  const built = mod.build(configured.value.boot, { transport, definitions });
  if (!built.ok) assert.fail(formatStartupError(built.error));
  return { code: await built.value.sync([]), seen };
}

describe("what the sync sends", () => {
  it("an application that declares nothing sends nothing, not even a token request", async () => {
    const r = await syncOf({});
    assert.deepEqual([r.code, r.seen], [0, []]);
  });

  it("only permissions that no role grants send nothing", async () => {
    const r = await syncOf({ permissions: [{ code: "orders:sales:order:read" }] });
    assert.deepEqual([r.code, r.seen], [0, []]);
  });

  it("an empty category is never sent as an empty list", async () => {
    const r = await syncOf({ docs: [], connections: [{ code: "erp", name: "ERP", description: "The ERP." }] });
    assert.equal(r.code, 0);
    assert.deepEqual(r.seen.filter((s) => s.key.endsWith("/sync")), [
      { key: "POST /api/applications/orders/connections/sync", body: { connections: [{ code: "erp", name: "ERP", description: "The ERP." }] } },
    ]);
  });

  it("sends items in declaration order, a page's title, and no tracksCompletion unless asked", async () => {
    const r = await syncOf({
      docs: [
        { slug: "zeta", content: "z" },
        { slug: "alpha", content: "a", title: "Alpha" },
      ],
      scheduledJobs: [
        { code: "z-job", name: "Z", cron: "0 0 * * * *" },
        { code: "a-job", name: "A", cron: "0 0 * * * *", tracksCompletion: true },
      ],
    });
    const docs = r.seen.find((s) => s.key === "POST /api/applications/orders/docs/sync")?.body;
    assert.deepEqual(docs, { docs: [{ slug: "zeta", content: "z" }, { slug: "alpha", content: "a", title: "Alpha" }] });
    const jobs = r.seen.find((s) => s.key === "POST /api/applications/orders/scheduled-jobs/sync")?.body as {
      jobs: { code: string; tracksCompletion?: boolean }[];
    };
    assert.deepEqual(jobs.jobs.map((j) => [j.code, j.tracksCompletion]), [["z-job", undefined], ["a-job", true]]);
  });
});
