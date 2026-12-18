import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { FakeClock } from "@seroni/testing";
import { signIn, startTestService, type TestService } from "./harness.ts";

// The server-rendered pages over the whole service, against a real PostgreSQL: Docker, or the server
// FW_TEST_DATABASE_URL names. The test file has a database of its own.

let service: TestService;
before(async () => {
  service = await startTestService(FakeClock.atIso("2026-01-05T08:00:00Z"));
});
after(() => service?.stop());

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
}

async function answer(res: Response): Promise<Answer> {
  return { status: res.status, headers: res.headers, body: await res.text() };
}

/** A page as a person of `client` with these platform roles asks for it. */
async function page(path: string, client: string, roles: readonly string[], extra: Readonly<Record<string, string>> = {}): Promise<Answer> {
  const headers = await signIn(service, client, roles);
  return answer(await service.client.get(path, { ...headers, ...extra }));
}

/** A form post, as the page's own form sends it; Datastar answers with a stream. */
async function postForm(path: string, client: string, roles: readonly string[], body: string, extra: Readonly<Record<string, string>> = {}): Promise<Answer> {
  const headers = await signIn(service, client, roles);
  return answer(
    await service.client.send({
      method: "POST",
      path,
      headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded", ...extra },
      body,
    }),
  );
}

describe("the pages", () => {
  it("show the signed-in person in the shell, and send the root to the list", async () => {
    const list = await page("/sample-items", "acme-pages", ["sample-app:viewer"]);
    assert.equal(list.status, 200);
    assert.ok(list.body.includes("Ada Lovelace") && list.body.includes("ada@example.com"), "the session's name and email");
    const root = await answer(await service.client.get("/"));
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "/sample-items");
  });

  it("list, open and close a sample item", async () => {
    const editor = ["sample-app:editor"];
    const list = await page("/sample-items", "acme-pages", editor);
    assert.equal(list.status, 200);
    assert.ok(list.body.includes("open-sample-item"));

    const opened = await postForm("/sample-items", "acme-pages", editor, "title=From+the+form");
    assert.equal(opened.status, 303, opened.body);
    const detail = opened.headers.get("location") ?? "";
    assert.match(detail, /^\/sample-items\/sampleitem_[A-Za-z0-9]+$/);
    assert.ok((opened.headers.get("set-cookie") ?? "").includes("sample-item-opened"));

    const shown = await page(detail, "acme-pages", editor);
    assert.equal(shown.status, 200);
    assert.ok(shown.body.includes("From the form"));
    assert.ok(shown.body.includes("close-sample-item"));
    assert.ok(shown.body.includes(`action="${detail}/close"`));
    assert.ok(shown.body.includes("@post(el.action)"));
    assert.ok((await page("/sample-items", "acme-pages", editor)).body.includes("From the form"));

    const closed = await postForm(`${detail}/close`, "acme-pages", editor, "");
    assert.equal(closed.status, 303);
    assert.equal(closed.headers.get("location"), detail);
    assert.ok(!(await page(detail, "acme-pages", editor)).body.includes("close-sample-item"), "a closed item still offers to close");

    assert.equal((await page("/sample-items/sampleitem_0000000000000", "acme-pages", editor)).status, 404);
  });

  it("answer a close that came from Datastar with a patch, and a flash only when it changed something", async () => {
    const editor = ["sample-app:editor"];
    const opened = await postForm("/sample-items", "acme-datastar", editor, "title=Patched");
    const detail = opened.headers.get("location") ?? "";
    const datastar = { "Datastar-Request": "true" };

    const first = await postForm(`${detail}/close`, "acme-datastar", editor, "", datastar);
    assert.equal(first.status, 200);
    assert.ok((first.headers.get("content-type") ?? "").includes("text/event-stream"));
    assert.ok(first.body.includes('id="sample-item-detail"'));
    assert.ok(first.body.includes("Sample item closed."));
    assert.ok(!first.body.includes("close-sample-item"), "the patched panel offers to close a closed item");

    const again = await postForm(`${detail}/close`, "acme-datastar", editor, "", datastar);
    assert.equal(again.status, 200);
    assert.ok(again.body.includes('id="sample-item-detail"'));
    assert.ok(!again.body.includes("Sample item closed."), "closing a closed item is no change, so no flash");
  });

  it("show a bad form's error next to the field", async () => {
    const bad = await postForm("/sample-items", "acme-bad", ["sample-app:editor"], "title=");
    assert.equal(bad.status, 422);
    assert.ok(bad.body.includes("open-sample-item-title-err"));
    assert.ok(bad.body.includes("A title is required."));
  });

  it("refuse a page to a person without the permission", async () => {
    assert.equal((await page("/sample-items", "acme-nobody", [])).status, 403);
    assert.equal((await postForm("/sample-items", "acme-viewer", ["sample-app:viewer"], "title=No")).status, 403);
  });

  it("count the client's sample items on the admin section's page", async () => {
    const editor = ["sample-app:editor"];
    const admin = ["sample-app:admin"];
    const client = "acme-counts";
    const opened = await service.client.post("/api/sample-items", { title: "Counted" }, await signIn(service, client, editor));
    assert.equal(opened.status, 201, await opened.text());

    const headers = await signIn(service, client, admin);
    const overview = await answer(await service.client.get("/api/admin/sample-items/overview", headers));
    assert.equal(overview.status, 200);
    assert.deepEqual(JSON.parse(overview.body), { open: 1, closed: 0 });
    const counts = await page("/admin/sample-items", client, admin);
    assert.equal(counts.status, 200);
    assert.ok(counts.body.includes("sample-items-admin-counts"));
    assert.ok(counts.body.includes("1 (0 flagged)"));
    assert.ok(counts.body.includes("0 (0 flagged)"));
    assert.ok((await page("/admin", client, admin)).status < 400);

    const asEditor = await signIn(service, client, editor);
    assert.equal((await service.client.get("/api/admin/sample-items/overview", asEditor)).status, 403);
    assert.equal((await page("/admin/sample-items", client, editor)).status, 403);
  });
});
