import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { formatRfc3339, instantFromMillis, type Context } from "@seroni/core";
import { committed } from "@seroni/usecase";
import { FakeClock } from "@seroni/testing";
import { MANAGE_PERMISSION, READ_PERMISSION, SampleItemId, SampleItemTitle } from "../src/sample-items/domain.ts";
import { sampleItemRepository } from "../src/sample-items/repository.ts";
import { REVIEW_ENDPOINT } from "../src/sample-items/review.ts";
import { REVIEW_AFTER_MS, REVIEW_JOB } from "../src/sample-items/usecases.ts";
import { caller, deliver, signIn, startTestService, type DispatchJobPayload, type TestService } from "./harness.ts";

// The service against a real PostgreSQL: Docker, or the server FW_TEST_DATABASE_URL names. Each test
// file has a database of its own.

const clock = FakeClock.atIso("2026-01-05T08:00:00Z");
let service: TestService;
before(async () => {
  service = await startTestService(clock);
});
after(() => service?.stop());

const viewer = caller("acme", "user", [READ_PERMISSION]);
const editor = caller("acme", "user", [READ_PERMISSION, MANAGE_PERMISSION]);

async function count(sql: string, params: readonly string[] = []): Promise<number> {
  const rows = await service.db.query(sql, params);
  assert.ok(rows.ok);
  return Number(rows.value.rows[0]?.["n"]);
}

const outboxRows = (type: string, id: string): Promise<number> =>
  count("SELECT count(*) AS n FROM outbox_messages WHERE type = $1 AND payload::text LIKE $2", [type, `%${id}%`]);

async function open(title: string, ctx: Context = editor): Promise<SampleItemId> {
  const parsed = SampleItemTitle.parse(title);
  assert.ok(parsed.ok);
  const run = await service.runner.run(service.sampleItemCases.open, ctx, { title: parsed.value });
  assert.ok(run.ok, run.ok ? "" : run.error.code);
  const id = SampleItemId.parse(committed(run.value).meta.subjectId);
  assert.ok(id.ok);
  return id.value;
}

async function close(id: SampleItemId, ctx: Context = editor): Promise<string> {
  const run = await service.runner.runDecision(service.sampleItemCases.close, ctx, { id });
  return run.ok ? run.value.kind : run.error.code;
}

async function reviewTimer(id: SampleItemId): Promise<DispatchJobPayload> {
  const rows = await service.db.query(
    "SELECT payload::text AS payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND payload::text LIKE $1",
    [`%${id}%`],
  );
  assert.ok(rows.ok);
  return JSON.parse(String(rows.value.rows[0]?.["payload"])) as DispatchJobPayload;
}

async function stored(id: SampleItemId, ctx: Context = editor) {
  const found = await sampleItemRepository.find(service.db, ctx.client, id);
  assert.ok(found.ok);
  return found.value;
}

describe("HTTP", () => {
  it("answers the health checks without a sign-in, and nothing else", async () => {
    assert.equal((await service.client.get("/health/live")).status, 200);
    assert.equal((await service.client.get("/health/ready")).status, 200);
    assert.equal((await service.client.get("/api/sample-items")).status, 401);
    assert.equal((await service.client.get("/api/admin/navigation")).status, 401);
    const session = await service.client.get("/auth/session");
    assert.deepEqual(await session.json(), { authenticated: false, loginUrl: "/auth/login" });
  });

  it("sends a person who signs in to the platform's authorization page", async () => {
    const answer = await service.client.get("/auth/login");
    assert.equal(answer.status, 302);
    const target = new URL(answer.headers.get("location") ?? "");
    assert.equal(target.pathname, "/oauth/authorize");
    assert.equal(target.searchParams.get("client_id"), "sample-app-web");
  });

  it("opens, reads, lists and closes a sample item as an editor", async () => {
    const headers = await signIn(service, "acme-http", ["sample-app:editor"]);
    const opened = await service.client.post("/api/sample-items", { title: " Over HTTP " }, headers);
    assert.equal(opened.status, 201);
    const view = (await opened.json()) as { id: string; title: string; status: string; version: number };
    assert.deepEqual([view.title, view.status, view.version], ["Over HTTP", "OPEN", 1]);
    const location = `/api/sample-items/${view.id}`;
    assert.equal(opened.headers.get("location"), location);
    assert.deepEqual(await (await service.client.get(location, headers)).json(), view);

    const closing = await service.client.post(`${location}/close`, undefined, headers);
    assert.equal(closing.status, 200);
    assert.equal(((await closing.json()) as { status: string }).status, "CLOSED");
    assert.equal((await service.client.post(`${location}/close`, undefined, headers)).status, 200);

    const second = await service.client.post("/api/sample-items", { title: "Another" }, headers);
    const { id: secondId } = (await second.json()) as { id: string };
    const ids = async (query: string): Promise<{ ids: string[]; next: string | undefined }> => {
      const answer = await service.client.get(`/api/sample-items${query}`, headers);
      assert.equal(answer.status, 200);
      const page = (await answer.json()) as { items: { id: string }[]; nextCursor?: string };
      return { ids: page.items.map((i) => i.id), next: page.nextCursor };
    };
    assert.deepEqual(await ids("?status=OPEN"), { ids: [secondId], next: undefined });
    // newest first: the page after an id holds the older ones
    assert.deepEqual(await ids(""), { ids: [secondId, view.id], next: undefined });
    assert.deepEqual(await ids("?limit=1"), { ids: [secondId], next: secondId });
    assert.deepEqual(await ids(`?limit=1&after=${secondId}`), { ids: [view.id], next: undefined });
    assert.deepEqual(await ids(`?status=CLOSED&after=${secondId}`), { ids: [view.id], next: undefined });
    assert.deepEqual(await ids(`?after=${view.id}`), { ids: [], next: undefined });
  });

  it("shows the admin area to an administrator, and to nobody else", async () => {
    const headers = await signIn(service, "acme-admin", ["sample-app:admin"]);
    await open("Counted", caller("acme-admin", "user", [READ_PERMISSION, MANAGE_PERMISSION]));
    const overview = await service.client.get("/api/admin/sample-items/overview", headers);
    assert.equal(overview.status, 200);
    assert.deepEqual(await overview.json(), { open: 1, closed: 0 });
    const navigation = await service.client.get("/api/admin/navigation", headers);
    const { sections } = (await navigation.json()) as { sections: { id: string }[] };
    assert.deepEqual(sections.map((section) => section.id), ["about", "config", "sample-items"]);

    const asEditor = await signIn(service, "acme-admin", ["sample-app:editor"]);
    assert.equal((await service.client.get("/api/admin/sample-items/overview", asEditor)).status, 403);
  });

  it("refuses a write that does not come from the application's own pages", async () => {
    const { Cookie } = await signIn(service, "acme-http", ["sample-app:editor"]);
    const sent = { Cookie: Cookie ?? "", "Sec-Fetch-Site": "cross-site" };
    assert.equal((await service.client.post("/api/sample-items", { title: "Forged" }, sent)).status, 403);
  });

  it("refuses a viewer who opens one, and a title that breaks the rules", async () => {
    const asViewer = await signIn(service, "acme-http", ["sample-app:viewer"]);
    assert.equal((await service.client.get("/api/sample-items", asViewer)).status, 200);
    assert.equal((await service.client.post("/api/sample-items", { title: "No" }, asViewer)).status, 403);
    const asNobody = await signIn(service, "acme-http", []);
    assert.equal((await service.client.get("/api/sample-items", asNobody)).status, 403);

    const asEditor = await signIn(service, "acme-http", ["sample-app:editor"]);
    for (const title of ["   ", "x".repeat(201)]) {
      const answer = await service.client.post("/api/sample-items", { title }, asEditor);
      assert.equal(answer.status, 400);
      assert.equal(((await answer.json()) as { error: string }).error, "VALIDATION");
    }
    assert.equal((await service.client.get("/api/sample-items/sampleitem_unknown", asEditor)).status, 404);
  });
});

describe("the use cases", () => {
  it("store a sample item with its event, its audit row and its review timer in one transaction", async () => {
    const id = await open("First item");
    assert.equal(await outboxRows("EVENT", id), 1);
    assert.equal(await outboxRows("AUDIT_LOG", id), 1);
    assert.equal(await outboxRows("DISPATCH_JOB", id), 1);

    const timer = await reviewTimer(id);
    assert.equal(timer.code, REVIEW_JOB);
    assert.equal(timer.targetUrl, service.platform.receivers.dispatchTarget(REVIEW_ENDPOINT));
    assert.equal(timer.scheduledFor, formatRfc3339(instantFromMillis(clock.now() + REVIEW_AFTER_MS)));
  });

  it("refuse a caller without the permission, and a person who flags", async () => {
    const id = await open("Guarded");
    assert.equal(await close(id, viewer), "PERMISSION_REQUIRED");
    const run = await service.runner.runDecision(service.sampleItemCases.flag, editor, { id });
    assert.equal(run.ok ? "flagged" : run.error.code, "SERVICE_REQUIRED");
    assert.equal((await stored(id))?.value.flagged, false);
  });

  it("close once; closing again changes nothing", async () => {
    const id = await open("To close");
    assert.equal(await close(id), "committed");
    assert.equal(await close(id), "no-change");
    assert.equal(await outboxRows("EVENT", id), 2);
    assert.equal((await stored(id))?.value.status, "CLOSED");
  });

  it("keep the sample items of one client from another", async () => {
    const id = await open("Private to acme");
    const other = caller("other", "user", [READ_PERMISSION, MANAGE_PERMISSION]);
    assert.equal(await close(id, other), "SAMPLE_ITEM_NOT_FOUND");
    assert.equal(await stored(id, other), undefined);
    const listed = await sampleItemRepository.list(service.db, other.client, { limit: 10 });
    assert.deepEqual(listed.ok && listed.value, []);
  });
});

describe("the review timer", () => {
  it("flags an open sample item once, however often it is delivered", async () => {
    const id = await open("To review");
    const timer = await reviewTimer(id);
    const delivery = { jobId: "djb_first", client: "acme" };

    const first = await deliver(service, timer, delivery);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ack: true });
    assert.equal((await stored(id))?.value.flagged, true);
    assert.equal(await outboxRows("EVENT", id), 2);

    assert.equal((await deliver(service, timer, delivery)).status, 200);
    assert.equal(await outboxRows("EVENT", id), 2);
  });

  it("changes nothing when the sample item was closed first", async () => {
    const id = await open("Closed in time");
    const timer = await reviewTimer(id);
    await close(id);
    assert.equal((await deliver(service, timer, { jobId: "djb_late", client: "acme" })).status, 200);
    assert.equal((await stored(id))?.value.flagged, false);
    assert.equal(await outboxRows("EVENT", id), 2);
  });

  it("is refused when it is not signed with the application's secret", async () => {
    const id = await open("Forged");
    const secret = randomBytes(32).toString("base64url");
    const answer = await deliver(service, await reviewTimer(id), { jobId: "djb_forged", client: "acme", secret });
    assert.equal(answer.status, 401);
    assert.equal((await stored(id))?.value.flagged, false);
  });
});
