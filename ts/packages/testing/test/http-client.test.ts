import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClientId, CorrelationId, PrincipalId, createContext, err, ok, serviceError, type Context } from "@seroni/core";
import { compileApp, json, noContent, route, validationError, problem, type ContextResolver } from "@seroni/http";
import { HttpTestClient, testContextResolver } from "../src/index.ts";

const context = (id: string, client: string): Context =>
  createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-test"),
    principal: { id: PrincipalId.of(id), kind: "user", permissions: [] },
  });

function client(resolver: ContextResolver = testContextResolver()): HttpTestClient {
  const echo = async (req: Request): Promise<Response> =>
    json(200, { headers: Object.fromEntries(req.headers), body: await req.text(), method: req.method });
  const app = compileApp({
    routes: [
      route({ method: "GET", path: "/me", auth: { context: true }, handler: (_r, { ctx }) => json(200, { who: ctx.principal?.id, client: ctx.client }) }),
      route({ method: "GET", path: "/echo", handler: echo }),
      route({ method: "POST", path: "/echo", handler: echo }),
      route({ method: "PUT", path: "/echo", handler: echo }),
      route({ method: "PATCH", path: "/echo", handler: echo }),
      route({ method: "DELETE", path: "/echo", handler: () => noContent() }),
      route({
        method: "GET",
        path: "/login",
        handler: () => {
          const headers = new Headers();
          headers.append("Set-Cookie", "sid=a=b; Path=/; HttpOnly; Max-Age=60");
          headers.append("Set-Cookie", "theme=dark");
          return noContent(headers);
        },
      }),
      route({ method: "GET", path: "/logout", handler: () => noContent({ "Set-Cookie": "sid=; Path=/; max-age=0" }) }),
      route({ method: "GET", path: "/invalid", handler: () => problem(validationError({ lines: "is required" })) }),
      route({ method: "GET", path: "/text", handler: () => new Response("plain") }),
    ],
    resolver,
  });
  if (!app.ok) return assert.fail(JSON.stringify(app.error));
  return new HttpTestClient(app.value);
}
type Echo = { readonly headers: Readonly<Record<string, string>>; readonly body: string; readonly method: string };

describe("HttpTestClient", () => {
  it("acts as a caller, each client on its own, also at the same time", async () => {
    const anyone = client();
    const ada = anyone.as(context("prn_ada", "acme"));
    const bob = anyone.as(context("prn_bob", "globex"));
    await (await anyone.get("/me")).refused(401, "UNAUTHENTICATED");
    const [a, b, none] = await Promise.all([ada.get("/me"), bob.get("/me"), anyone.get("/me")]);
    assert.deepEqual(await a.expect(200), { who: "prn_ada", client: "acme" });
    assert.deepEqual(await b.expect(200), { who: "prn_bob", client: "globex" });
    assert.equal(none.status, 401);
    assert.equal((await ada.withHeader("X-A", "1").get("/me")).status, 200, "a derived client keeps the caller");
  });

  it("asks the application's own resolver when no caller is given", async () => {
    const real: ContextResolver = {
      resolve: async (request) =>
        request.headers.get("authorization") === "Bearer t-1" ? ok(context("prn_token", "acme")) : err(serviceError(401, "INVALID_TOKEN", "no")),
    };
    const c = client(testContextResolver(real));
    assert.deepEqual(await (await c.withBearer("t-1").get("/me")).expect(200), { who: "prn_token", client: "acme" });
    await (await c.get("/me")).refused(401, "INVALID_TOKEN");
    assert.equal((await c.as(context("prn_ada", "acme")).get("/me")).status, 200);
  });

  it("keeps, sends and drops cookies, and gives a derived client an empty jar", async () => {
    const c = client();
    await (await c.get("/login")).expect(204);
    assert.deepEqual([...c.cookies], [["sid", "a=b"], ["theme", "dark"]]);
    const sent = async (of: HttpTestClient, headers?: Record<string, string>): Promise<string | undefined> =>
      (await (await of.get("/echo", headers)).json<Echo>()).headers["cookie"];
    assert.equal(await sent(c), "sid=a=b; theme=dark");
    assert.equal(await sent(c, { Cookie: "x=1" }), "x=1; sid=a=b; theme=dark");
    assert.equal(await sent(c.sameOrigin()), undefined);
    await c.get("/logout");
    assert.deepEqual([...c.cookies.keys()], ["theme"]);
    c.addCookie("fw_session=h=1");
    assert.equal(await sent(c), "theme=dark; fw_session=h=1");
    c.clearCookies();
    assert.equal(await sent(c), undefined);
    assert.throws(() => c.addCookie("nothing"), /name=value/);
  });

  it("sends the origin, forms, JSON and raw bodies", async () => {
    const c = client();
    const from = await (await c.withOrigin("https://a.example").withOrigin("https://b.example").sameOrigin().get("/echo")).json<Echo>();
    assert.deepEqual([from.headers["origin"], from.headers["sec-fetch-site"]], ["https://b.example", "same-origin"]);
    const form = await (await c.postForm("/echo", { q: "a b&c", n: "1" })).json<Echo>();
    assert.deepEqual([form.body, form.headers["content-type"]], ["q=a+b%26c&n=1", "application/x-www-form-urlencoded"]);
    for (const [method, answer] of [["POST", await c.post("/echo", { a: 1 })], ["PUT", await c.put("/echo", { a: 1 })], ["PATCH", await c.patch("/echo", { a: 1 })]] as const) {
      const got = await answer.json<Echo>();
      assert.deepEqual([got.method, got.body, got.headers["content-type"]], [method, '{"a":1}', "application/json"]);
    }
    const raw = await (await c.send("POST", "/echo", { body: "<a/>", headers: { "Content-Type": "text/xml" } })).json<Echo>();
    assert.deepEqual([raw.body, raw.headers["content-type"]], ["<a/>", "text/xml"]);
    assert.equal(await (await c.delete("/echo")).expect(204), undefined);
  });

  it("says which request failed and what the application answered", async () => {
    const c = client();
    const invalid = await c.get("/invalid");
    await invalid.refused(400, "VALIDATION", "lines");
    await assert.rejects(invalid.expect(200), (e: Error) => /^GET \/invalid: the status is 400, not 200\nbody: \{"error":"VALIDATION"/.test(e.message));
    await assert.rejects(invalid.refused(400, "CONFLICT"), /the error is "VALIDATION", not "CONFLICT"/);
    await assert.rejects(invalid.refused(400, "VALIDATION", "lines", "note"), /the details do not name note/);
    await assert.rejects((await c.get("/text")).json(), /GET \/text: the body is not JSON\nbody: plain/);
  });
});
