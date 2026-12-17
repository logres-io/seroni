import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ServiceClient } from "@seroni/httpclient";
import { FakeHttp, StrayRequestError } from "@seroni/httpclient/testing";

describe("FakeHttp", () => {
  it("answers a sequence to the retries of one call, and records each attempt", async () => {
    const http = new FakeHttp().onSequence(
      "GET",
      "api.example.test/v1/rates/*",
      { failure: "connect" },
      { status: 503 },
      { json: { rate: "18.50" } },
    );
    const rates = http.client({ name: "rates", baseUrl: "https://api.example.test/v1" });
    const started = performance.now();
    const res = await rates.get("/rates/{pair}", { pathParams: { pair: "USD-ZAR" }, query: { at: "now" } });
    assert.ok(performance.now() - started < 150, "the waits between attempts are left out");
    assert.ok(res.ok);
    assert.deepEqual(res.value.json(), { ok: true, value: { rate: "18.50" } });
    assert.equal(res.value.header("content-type"), "application/json");

    http.assertSentCount(3);
    const sent = http.assertSent((r) => r.method === "GET" && r.path === "/v1/rates/USD-ZAR");
    assert.equal(sent.query.get("at"), "now");
    http.assertNotSent((r) => r.path === "/v1/other");

    await assert.rejects(rates.get("/rates/{pair}", { pathParams: { pair: "x" } }), /no answer is left in the sequence/);
    await assert.rejects(rates.get("/unmatched"), StrayRequestError);
  });

  it("takes the first stub that matches, by method and by path, URL or host", async () => {
    const http = new FakeHttp()
      .on("post", "/v1/orders", (r) => ({ status: 201, text: `got ${(r.json() as { n: number }).n} ${r.headers.get("x-key")}` }))
      .on("*", "https://a.example/v1/orders?x=1", { status: 209 })
      .on("GET", "a.example/*/orders", { body: new Uint8Array([1, 2]) })
      .on("GET", "/v1.orders", { status: 500 });
    const c = http.client({ name: "orders", baseUrl: "https://a.example/v1" });
    const posted = await c.post("/orders", { json: { n: 4 }, headers: { "X-Key": "k" } });
    assert.equal(posted.ok && `${posted.value.status} ${posted.value.bodyText()}`, "201 got 4 k");
    const whole = await c.get("/orders", { query: { x: "1" } });
    assert.equal(whole.ok && whole.value.status, 209);
    const bytes = await c.get("/orders");
    assert.deepEqual(bytes.ok && [...bytes.value.bodyBytes], [1, 2]);
    await assert.rejects(c.delete("/orders"), StrayRequestError);

    http.allowUnmatched(204);
    const unmatched = await c.delete("/orders");
    assert.equal(unmatched.ok && unmatched.value.status, 204);
    http.preventStrayRequests();
    await assert.rejects(c.delete("/orders"), StrayRequestError);
  });

  it("gives an application's registry, with the real client's authentication and size limit", async () => {
    const http = new FakeHttp()
      .on("POST", "https://id.example/token", { json: { access_token: "t1", expires_in: 60 } })
      .on("GET", "/big", { text: "x".repeat(100) })
      .on("GET", "/late", { failure: "timeout" });
    const clients = http.clients();
    const c = clients.register({
      name: "orders",
      baseUrl: "https://a.example",
      maxResponseBytes: 10,
      tls: { ca: "not looked at" },
      auth: {
        kind: "client-credentials",
        options: { tokenUrl: "https://id.example/token", clientId: "c", clientSecret: () => "s" },
      },
    });
    assert.equal(clients.get("orders"), c);
    const big = await c.get("/big");
    assert.equal(!big.ok && big.error.kind, "response_too_large");
    assert.equal(http.assertSent((r) => r.path === "/big").headers.get("authorization"), "Bearer t1");
    const late = await c.get("/late");
    assert.equal(!late.ok && late.error.kind, "timeout");
    http.assertSentCount(5); // the token, /big, and three attempts for /late
    const stopped = await c.get("/late", { signal: AbortSignal.abort() });
    assert.equal(!stopped.ok && stopped.error.kind, "canceled");
  });

  it("fails an assertion with what was sent, without headers or bodies", async () => {
    const http = new FakeHttp().on("*", "*", {});
    http.assertNothingSent();
    const c = new ServiceClient({ name: "a", baseUrl: "https://a.example", transport: http.transport });
    await c.post("/p", { json: { secret: "hunter2" } });
    for (const check of [
      () => http.assertNothingSent(),
      () => http.assertSentCount(2),
      () => http.assertSent((r) => r.path === "/q"),
    ]) {
      assert.throws(check, (e) => e instanceof assert.AssertionError && e.message.includes("POST /p") && !e.message.includes("hunter2"));
    }
    assert.throws(() => http.assertNotSent((r) => r.path === "/p"), /unexpected request: POST \/p/);
  });
});
