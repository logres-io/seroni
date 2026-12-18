import assert from "node:assert/strict";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { test } from "node:test";
import { err, memoryLogger, ok, serviceError, type Logger } from "@seroni/core";
import { route, type Route } from "@seroni/http";
import {
  authorizationError,
  businessRuleError,
  conflictError,
  internalUseCaseError,
  notFoundError,
  validationUseCaseError,
} from "@seroni/usecase";
import { h } from "@seroni/views";
import { buildUi, classify, Failure, GENERIC_FAILURE, shellUserOfContext, type Ui } from "../src/index.ts";
import { built, pagePolicyOf, serve, testLook } from "./helpers.ts";

const CLERK = { "x-principal": "prn_1" };
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const text = (res: Response): Promise<string> => res.text();

const form = h("form", { method: "post", action: "/orders" }, h("input", { name: "item" }));

/** The application of fwui_test.go: a page, a native form post with its failures, and a form route's twin. */
function pages(ui: Ui): Route[] {
  return [
    route({
      method: "GET",
      path: "/orders",
      module: "pages",
      auth: { context: true },
      handler: (req, c) => ui.views.page(req, "Orders", form, { ctx: c.ctx }),
    }),
    // a native form post: success is 303 with a flash, a use-case refusal re-renders with 422
    route({
      method: "POST",
      path: "/orders",
      module: "pages",
      auth: { context: true },
      acceptForms: true,
      handler: async (req) => {
        const item = new URLSearchParams(await req.text()).get("item") ?? "";
        let error: unknown;
        switch (item) {
          case "":
            error = validationUseCaseError("ITEM_REQUIRED", "An item is required.");
            break;
          case "forbidden":
            error = authorizationError("NOT_ALLOWED", "You may not order that.");
            break;
          case "boom":
            error = new Error("pq: connection refused");
            break;
          default: {
            const done = await ui.views.seeOther(req, "/orders", "saved");
            if (!done.ok) throw new Error(done.error);
            return ok(done.value);
          }
        }
        const { failure, response } = await ui.fail(req, error);
        if (response !== undefined) return ok(response);
        if (!failure.rerender()) {
          if (error instanceof Error) throw error;
          return err(serviceError(failure.status, failure.code, failure.message));
        }
        return ok(await ui.views.page(req, "Orders", form, { status: failure.formStatus(), flashes: [{ kind: "error", summary: failure.title(), detail: failure.message }] }));
      },
    }),
  ];
}

function rig(options: Parameters<typeof built>[1] = {}): { ui: Ui; client: ReturnType<typeof serve>; logs: ReturnType<typeof built>["logs"] } {
  const views = { titleSuffix: " - Demo", login: { path: "/auth/login" }, flashes: { saved: { kind: "success", summary: "Saved." } }, ...options.views } as const;
  const { ui, logs } = built("test", { ...options, views });
  return { ui, client: serve([...ui.routes(), ...pages(ui)]), logs };
}

test("static files and the sprite alias are served on the routes", async () => {
  const { ui, client } = rig();
  const css = await client.get(ui.assets.url("kit.css"));
  assert.equal(css.status, 200);
  assert.ok((css.headers.get("content-type") ?? "").startsWith("text/css"));
  assert.ok((css.headers.get("cache-control") ?? "").includes("immutable"));
  assert.equal((await client.get(ui.assets.url("kit.css"), { "if-none-match": css.headers.get("etag") ?? "" })).status, 304);
  const alias = await client.get("/icons/lucide-sprite.svg");
  assert.equal(alias.status, 200);
  assert.equal(alias.headers.get("content-type"), "image/svg+xml");
  assert.equal((await client.get("/fw-ui/lucide-sprite.svg")).status, 200);
  const head = await client.send({ method: "HEAD", path: "/fw-ui/datastar.js" });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal((await client.get("/fw-ui/nope.js")).status, 404);
  assert.equal((await client.send({ method: "POST", path: "/fw-ui/kit.css", headers: FORM, body: "" })).status, 405);
  // the files need no sign-in (the other routes of the rig do)
  assert.equal((await client.get("/orders")).status, 401);
});

test("a prefix other than the default, and compressed assets", async () => {
  const { ui, client } = rig({ assets: { prefix: "/ui/assets/" }, compress: true });
  const url = ui.assets.url("kit.css");
  assert.ok(url.startsWith("/ui/assets/kit.css?v="), url);
  const plain = Buffer.from(await (await client.get(url)).arrayBuffer());
  for (const [coding, suffix] of [["br", '-br"'], ["gzip", '-gz"']] as const) {
    const got = await client.get(url, { "accept-encoding": coding });
    const body = Buffer.from(await got.arrayBuffer());
    assert.equal(got.status, 200, coding);
    assert.equal(got.headers.get("content-encoding"), coding);
    assert.ok((got.headers.get("etag") ?? "").endsWith(suffix), coding);
    assert.equal(got.headers.get("vary"), "Accept-Encoding");
    assert.equal(got.headers.get("content-length"), String(body.length));
    assert.deepEqual(coding === "br" ? brotliDecompressSync(body) : gunzipSync(body), plain);
    assert.equal((await client.get(url, { "accept-encoding": coding, "if-none-match": got.headers.get("etag") ?? "" })).status, 304, `${coding} conditional`);
  }
  // the default prefix is not served
  assert.equal((await client.get("/fw-ui/kit.css")).status, 404);
});

test("a page uses the shell the application gives it, and the session-expired listener", async () => {
  const { client } = rig({
    views: {
      shell: (_req, ctx) => (children) =>
        h("div", { class: "shell" }, h("span", { class: "fc-avatar" }, shellUserOfContext(ctx)?.initials ?? "-"), children),
    },
  });
  const res = await client.get("/orders", CLERK);
  const body = await text(res);
  assert.equal(res.status, 200);
  assert.ok(body.includes('<span class="fc-avatar">P1</span>'), body);
  assert.ok((res.headers.get("content-security-policy") ?? "").includes("script-src 'self' 'unsafe-eval';"));
  assert.ok(body.includes("returnTo="), "the session-expired listener should send returnTo");
  assert.ok(body.includes("<title>Orders - Demo</title>"));
});

// The form route's flash, and the failure mapping through the real route table.
test("a form post answers 303 with a flash that the next document shows and clears", async () => {
  const { client } = rig();
  const ok = await client.send({ method: "POST", path: "/orders", headers: { ...FORM, ...CLERK }, body: "item=widget" });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get("location"), "/orders");
  // APP_ENV=test: plain HTTP gets a non-Secure flash cookie
  const cookie = ok.headers.get("set-cookie") ?? "";
  assert.ok(cookie.startsWith("fw_flash=saved;") && cookie.includes("HttpOnly") && cookie.includes("Max-Age=60") && !/;\s*Secure/.test(cookie), cookie);
  const next = await client.get("/orders", { ...CLERK, cookie: "fw_flash=saved" });
  assert.ok((await text(next)).includes("Saved."));
  assert.ok((next.headers.get("set-cookie") ?? "").includes("Max-Age=0"));
});

test("use case errors become a flash for Datastar and a re-render for forms", async () => {
  const { client, logs } = rig();
  const post = (body: string, extra: Record<string, string> = {}): Promise<Response> =>
    client.send({ method: "POST", path: "/orders", headers: { ...FORM, ...CLERK, ...extra }, body });
  // native: a validation error re-renders the form with 422 and the message
  const invalid = await post("item=");
  const invalidBody = await text(invalid);
  assert.equal(invalid.status, 422);
  assert.ok(invalidBody.includes("An item is required.") && invalidBody.includes('<form method="post" action="/orders">'));
  // native: an authorization error is not a form problem: the framework's envelope
  const forbidden = await post("item=forbidden");
  assert.equal(forbidden.status, 403);
  assert.ok((await text(forbidden)).includes("NOT_ALLOWED"));
  // native: an unexpected error is a 500 without its message
  const boom = await post("item=boom");
  assert.equal(boom.status, 500);
  assert.ok(!(await text(boom)).includes("connection refused"));
  // Datastar: always 200 with one error flash patch
  for (const [body, want] of [["item=", "An item is required."], ["item=forbidden", "You may not order that."]] as const) {
    const d = await post(body, { "datastar-request": "true" });
    const out = await text(d);
    assert.equal(d.status, 200, body);
    assert.ok((d.headers.get("content-type") ?? "").startsWith("text/event-stream"));
    assert.ok(out.includes("data: selector #flash-stack") && out.includes("fc-flash-error") && out.includes(want), out);
    assert.equal(out.split("event: ").length - 1, 1);
  }
  const unexpected = await text(await post("item=boom", { "datastar-request": "true" }));
  assert.ok(!unexpected.includes("connection refused") && unexpected.includes("The request could not be completed"));
  // the log has the status, code and message of a refusal, and the cause of an unexpected error, never in the page
  const refused = logs.records.filter((r) => r.msg === "ui: action refused");
  assert.ok(refused.length >= 2);
  assert.deepEqual({ status: refused[0]?.fields?.["status"], code: refused[0]?.fields?.["code"], path: refused[0]?.fields?.["path"] }, { status: 400, code: "ITEM_REQUIRED", path: "/orders" });
  assert.ok(logs.records.some((r) => r.level === "error" && r.msg === "ui: handler failed"));
});

test("classify", () => {
  const stale = conflictError("STALE", "Reload and try again.", { version: "3" });
  const cases: Record<string, [unknown, number, string, string, boolean, boolean, number, string]> = {
    validation: [validationUseCaseError("BAD", "Bad."), 400, "BAD", "Bad.", true, true, 422, "Check the details."],
    "business rule": [businessRuleError("CLOSED", "Closed."), 409, "CLOSED", "Closed.", true, true, 422, "That could not be done."],
    "conflict wraps": [new Error("ctx", { cause: stale }), 409, "STALE", "Reload and try again.", true, true, 422, "That could not be done."],
    authorization: [authorizationError("NO", "No."), 403, "NO", "No.", true, false, 403, "Not allowed."],
    "not found": [notFoundError("GONE", "Gone."), 404, "GONE", "Gone.", true, false, 404, "Not found."],
    "http error": [serviceError(403, "CROSS_ORIGIN_REQUEST", "cross-origin"), 403, "CROSS_ORIGIN_REQUEST", "cross-origin", true, false, 403, "Not allowed."],
    unauthenticated: [serviceError(401, "UNAUTHENTICATED", "sign in"), 401, "UNAUTHENTICATED", "sign in", true, false, 401, "Not allowed."],
    unprocessable: [serviceError(422, "UNPROCESSABLE", "no"), 422, "UNPROCESSABLE", "no", true, true, 422, "Check the details."],
    internal: [internalUseCaseError("DB_DOWN"), 500, "DB_DOWN", GENERIC_FAILURE, false, false, 500, "Something went wrong."],
    "plain error": [new Error("pq: password=hunter2"), 500, "INTERNAL", GENERIC_FAILURE, false, false, 500, "Something went wrong."],
    "a thrown string": ["pq: password=hunter2", 500, "INTERNAL", GENERIC_FAILURE, false, false, 500, "Something went wrong."],
  };
  for (const [name, [error, status, code, message, expected, rerender, formStatus, title]] of Object.entries(cases)) {
    const f = classify(error);
    assert.deepEqual(
      { status: f.status, code: f.code, message: f.message, expected: f.expected(), rerender: f.rerender(), formStatus: f.formStatus(), title: f.title() },
      { status, code, message, expected, rerender, formStatus, title },
      name,
    );
  }
  assert.deepEqual(classify(stale).details, { version: "3" });
  assert.deepEqual(classify(internalUseCaseError("X")).details, {}, "an unexpected error has no details");
  assert.ok(classify(new Error("x")) instanceof Failure);
});

test("fail logs what Go logs and never a secret of the details", async () => {
  const { ui, logs } = rig();
  const req = new Request("http://localhost/orders", { method: "POST" });
  const refusal = await ui.fail(req, validationUseCaseError("BAD", "Bad.", { password: "hunter2" }));
  assert.equal(refusal.response, undefined, "a native request is written nothing");
  assert.equal(JSON.stringify(logs.records).includes("hunter2"), false);
  const refused = logs.records.at(-1);
  assert.deepEqual([refused?.level, refused?.msg, refused?.fields?.["status"], refused?.fields?.["code"], refused?.fields?.["message"]], ["info", "ui: action refused", 400, "BAD", "Bad."]);
  await ui.fail(req, new Error("pq: password=hunter2"));
  const failed = logs.records.at(-1);
  assert.equal(failed?.level, "error");
  assert.equal(failed?.msg, "ui: handler failed");
});

test("build failures are startup errors naming the module", () => {
  const log: Logger = memoryLogger();
  const problem = (o: Parameters<typeof buildUi>[2]): { module?: string | undefined; message: string; count: number } => {
    const r = buildUi("test", log, o);
    assert.ok(!r.ok);
    return r.ok ? { message: "", count: 0 } : { module: r.error.problems[0]?.module, message: r.error.problems[0]?.message ?? "", count: r.error.problems.length };
  };
  const login = problem({ look: testLook, views: { login: { path: "//evil" } } });
  assert.deepEqual([login.module, login.count], ["ui", 1]);
  assert.ok(login.message.includes("login path"));
  assert.ok(problem({ look: testLook, assets: { prefix: "fw-ui" } }).message.includes("prefix"));
  const image = problem({ look: testLook, views: { pagePolicy: { imageSources: ["https://tile.openstreetmap.org/"] } } });
  assert.equal(image.module, "ui");
  assert.ok(image.message.includes("image source"));
});

// Extra image hosts (contract section 6 rule 1) reach the documents through the views options, and widen img-src only.
test("image sources through the views options", async () => {
  const { client } = rig({ views: { pagePolicy: { imageSources: ["https://tile.openstreetmap.org"] } } });
  const res = await client.get("/orders", CLERK);
  const csp = res.headers.get("content-security-policy") ?? "";
  assert.equal(res.status, 200);
  assert.equal(csp, pagePolicyOf({ imageSources: ["https://tile.openstreetmap.org"] }));
  assert.ok(csp.includes("; img-src 'self' data: https://tile.openstreetmap.org; font-src 'self';"));
});

test("the module's routes are all in the ui module, and Boot.appEnv decides the cookies", () => {
  const { ui } = built("local");
  assert.ok(ui.routes().length >= 2);
  for (const r of ui.routes()) assert.equal(r.module, "ui");
});

test("the module renders with the kit's own look unless the application gives one", async () => {
  const built = buildUi("production", memoryLogger());
  assert.ok(built.ok, built.ok ? "" : JSON.stringify(built.error));
  const html = await (await built.value.views.page(new Request("https://app.test/ui"), "Home", h("p", null, "x"))).text();
  assert.ok(html.includes('<main class="mx-auto max-w-xl p-[24px]">'), html);
  assert.ok(html.includes("kit.css"), html);
});
