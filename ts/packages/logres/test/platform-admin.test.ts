import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ServiceClient, noRetry } from "@seroni/httpclient";
import { PlatformAdminClient, PlatformClient, type PlatformError } from "../src/index.ts";
import type { Result } from "@seroni/core";
import { FAKE_CLIENT_ID, FAKE_CLIENT_SECRET, FakePlatform } from "../src/testing/index.ts";

let fake: FakePlatform;
beforeEach(async () => {
  fake = await FakePlatform.start();
});
afterEach(() => fake.close());

function client(enabled = true): PlatformAdminClient {
  const http = new ServiceClient({
    name: "platform",
    baseUrl: fake.baseUrl,
    retry: noRetry(),
    auth: {
      kind: "client-credentials",
      options: { tokenUrl: `${fake.baseUrl}/oauth/token`, clientId: FAKE_CLIENT_ID, clientSecret: () => FAKE_CLIENT_SECRET },
    },
  });
  return new PlatformAdminClient(new PlatformClient({ application: "orders", httpClient: http, enabled }));
}

function value<T>(r: Result<T, PlatformError>): T {
  return r.ok ? r.value : assert.fail(r.error.message);
}

const sent = (method: string, path: string): Record<string, string> =>
  Object.fromEntries(fake.requests(method, path).at(-1)?.query ?? []);

describe("PlatformAdminClient", () => {
  it("reads users of this application, sends only the filters given, and leaves out what the platform left out", async () => {
    const ada = { id: "prn_1", email: "ada@example.test", name: "Ada", active: true, clientId: "clt_1", idpType: "OIDC", roles: ["orders:clerk"], createdAt: "2026-12-01T00:00:00Z" };
    fake.respond("GET", "/api/applications/orders/users", { json: { users: [{ ...ada, invitation: "", lastLoginAt: null, passwordHash: "x" }], total: 7 } });
    const page = value(await client().users({ roles: ["orders:clerk", "orders:boss"], active: true, q: " " }));
    assert.deepEqual(page, { items: [ada], total: 7 });
    assert.deepEqual(sent("GET", "/api/applications/orders/users"), { active: "true", roles: "orders:clerk,orders:boss", page: "0", pageSize: "50" });
    const missing = await client().user("prn_2");
    assert.equal(missing.ok ? "" : missing.error.kind, "not_found");
  });

  it("invites, and never shows the link in a log or a JSON text", async () => {
    const path = "/api/applications/orders/users";
    fake.respond("POST", path, { json: { id: "prn_9", inviteLink: "https://p.example.test/i/hunter2", invitationSent: false } });
    const made = value(await client().invite({ email: "a@example.test", name: "A", clientId: "acme", roles: ["orders:clerk"], sendInvitation: false, returnInviteLink: true }));
    assert.equal(made.inviteLink?.reveal(), "https://p.example.test/i/hunter2");
    assert.doesNotMatch(`${JSON.stringify(made)} ${String(made.inviteLink)}`, /hunter2/);
    assert.deepEqual(fake.requests("POST", path)[0]?.json(), {
      email: "a@example.test", name: "A", clientId: "acme", roles: ["orders:clerk"], sendInvitation: false, returnInviteLink: true,
    });
    fake.respond("POST", path, { status: 409, json: { error: "EMAIL_EXISTS", message: "already there" } });
    const refused = await client().invite({ email: "a@example.test", name: "A", clientId: "acme", roles: [] });
    assert.deepEqual(refused.ok ? {} : [refused.error.kind, refused.error.code], ["rejected", "EMAIL_EXISTS"]);

    fake.respond("POST", "/api/applications/orders/invitations/prn_9/resend", { json: { expiresAt: "2026-12-20T00:00:00Z" } });
    assert.deepEqual(value(await client().resendInvitation("prn_9")), { expiresAt: "2026-12-20T00:00:00Z" });
    fake.respond("DELETE", "/api/applications/orders/invitations/prn_9", { status: 204 });
    assert.equal(value(await client().revokeInvitation("prn_9")), undefined);
    fake.respond("GET", "/api/applications/orders/invitations", { json: { invitations: [], total: 0 } });
    assert.deepEqual(value(await client().invitations({ status: "PENDING", page: 2 })), { items: [], total: 0 });
    assert.deepEqual(sent("GET", "/api/applications/orders/invitations"), { status: "PENDING", page: "2", pageSize: "50" });
  });

  it("reads events and their payload with every digit, and the dispatch jobs and attempts", async () => {
    const event = { id: "evt_1", type: "orders:sales:order:placed", source: "orders:sales", time: "2026-12-01T00:00:00Z" };
    fake.respond("GET", "/api/events", { json: [event] });
    assert.deepEqual(value(await client().events({ type: event.type })), [event]);
    assert.deepEqual(sent("GET", "/api/events"), { applications: "orders", type: event.type, limit: "50", offset: "0" });
    fake.respond("GET", "/api/events/evt_1", { body: `{"id":"evt_1","type":"t","source":"s","time":"t","data":{"n":12345678901234567890},"contextData":[{"key":"k","value":"v"}]}` });
    const detail = value(await client().event("evt_1"));
    assert.equal(detail.data, '{\n  "n": 12345678901234567890\n}');
    assert.deepEqual(detail.context, [{ key: "k", value: "v" }]);

    const job = { id: "dj_1", code: "orders:x", status: "FAILED", kind: "TASK", targetUrl: "https://t.example.test/", mode: "IMMEDIATE", createdAt: "c", attemptCount: 2 };
    fake.respond("GET", "/api/dispatch-jobs", { json: [job] });
    fake.respond("GET", "/api/dispatch-jobs/dj_1", { json: { ...job, maxRetries: 3 } });
    fake.respond("GET", "/api/dispatch-jobs/event/evt_1", { json: [job] });
    fake.respond("GET", "/api/dispatch-jobs/dj_1/attempts", { json: [{ attemptNumber: 1, attemptedAt: "a", responseCode: 500, success: false }] });
    const c = client();
    assert.deepEqual(value(await c.dispatchJobs({ statuses: ["FAILED", "EXPIRED"], offset: 10 })), [job]);
    assert.deepEqual(sent("GET", "/api/dispatch-jobs"), { applications: "orders", statuses: "FAILED,EXPIRED", limit: "50", offset: "10" });
    assert.equal(value(await c.dispatchJob("dj_1")).maxRetries, 3);
    assert.deepEqual(value(await c.dispatchJobsOfEvent("evt_1")), [job]);
    assert.deepEqual(value(await c.dispatchJobAttempts("dj_1")), [{ attemptNumber: 1, attemptedAt: "a", responseCode: 500, responseBody: "", success: false }]);
  });

  it("reads event types and roles; a refusal there explains nothing to the caller", async () => {
    fake.respond("GET", "/api/event-types", { json: { items: [{ id: "e", code: "c", eventName: "placed", specVersions: [{ version: "1", status: "CURRENT", schema: { a: 1 } }] }] } });
    const [type] = value(await client().eventTypes({ status: "CURRENT" }));
    assert.equal(type?.event, "placed");
    assert.equal(type?.versions[0]?.schema, '{\n  "a": 1\n}');
    assert.deepEqual(sent("GET", "/api/event-types"), { application: "orders", status: "CURRENT" });
    fake.respond("GET", "/api/roles/orders:clerk", { json: { id: "r", name: "orders:clerk", permissions: ["orders:a:b:c"] } });
    assert.deepEqual(value(await client().role("orders:clerk")).permissions, ["orders:a:b:c"]);
    fake.respond("GET", "/api/roles", { status: 400, json: { error: "WHATEVER" } });
    const refused = await client().roles();
    assert.equal(refused.ok ? "" : refused.error.kind, "other");
  });

  it("fails on an answer it cannot read without saying what was in it, and on a disabled client", async () => {
    fake.respond("GET", "/api/applications/orders/users/prn_1", { json: { id: "prn_1", email: 7, name: "hunter2" } });
    const bad = await client().user("prn_1");
    assert.equal(bad.ok ? "" : bad.error.message, "the platform answered with something the module cannot read");
    const off = await client(false).users();
    assert.equal(off.ok ? "" : off.error.kind, "disabled");
  });
});
