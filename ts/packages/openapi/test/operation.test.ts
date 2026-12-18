import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  memoryLogger,
  ok,
  err,
  permission,
  serviceError,
  type Context,
  type Permission,
} from "@seroni/core";
import { TestClient, compileApp, group, route, type ContextResolver } from "@seroni/http";
import { Obj, validateSchema } from "@seroni/schema";
import {
  Arr,
  Bool,
  Check,
  Dflt,
  Enum,
  Int,
  Int32,
  Opt,
  Rec,
  Str,
  Text,
  Num,
  Json,
  MapOf,
  Disc,
  DateTime,
  UniqueArr,
  Lazy,
  Lit,
  bind,
  operation,
  reply,
  serveOperations,
  type BoundOperation,
} from "../src/index.ts";

// ---- a small API --------------------------------------------------------------------------------

const read = permission("items:item:read");
const manage = permission("items:item:manage");

const Colour = Enum(["RED", "GREEN", "BLUE"]);
const Line = Rec("Line", { sku: Text({ notBlank: true }), quantity: Int32({ minimum: 1, maximum: 99 }) });
const ItemBody = Rec("ItemBody", {
  name: Text({ notBlank: true, maxLength: 5 }),
  code: Text({ minLength: 3, pattern: "[A-Z]+" }),
  qty: Int32({ minimum: 1, maximum: 99 }),
  ratio: Opt(Num({ minimum: 1, maximum: 2.5 })),
  tags: Opt(Arr(Text({ maxLength: 3 }), { minItems: 1, maxItems: 2 })),
  mode: Opt(Text({ oneOf: ["slow", "fast"] })),
  line: Opt(Line),
  lines: Opt(Arr(Line)),
  free: Opt(Check(Text(), { code: "NOT_FREE", message: "is taken", valid: (v: string) => v !== "x" })),
  anything: Opt(Json()),
  when: Opt(DateTime()),
  totals: Opt(MapOf(Int({ minimum: 0 }))),
  colours: Opt(UniqueArr(Colour)),
});
const ItemView = Rec("ItemView", { id: Str(), name: Str(), note: Opt(Str()) });

const getItem = operation({
  id: "getItem",
  method: "GET",
  path: "/api/items/{id}",
  params: { id: Int() },
  query: { colour: Opt(Colour), limit: Dflt(Int32(), 20), flag: Bool(), status: Arr(Colour) },
  response: ItemView,
  auth: { context: true, permission: read },
});
const createItem = operation({
  id: "createItem",
  method: "POST",
  path: "/api/items",
  body: ItemBody,
  response: ItemView,
  status: 201,
  auth: { context: true, permission: manage },
  errors: [{ status: 409, code: "NAME_TAKEN", message: "a item has this name" }],
});
const deleteItem = operation({
  id: "deleteItem",
  method: "DELETE",
  path: "/api/items/{id}",
  params: { id: Str() },
  auth: { context: true, permission: manage },
});
const ping = operation({ id: "ping", method: "POST", path: "/api/ping", response: ItemView });
const opsOnly = operation({
  id: "opsOnly",
  method: "GET",
  path: "/api/ops",
  response: ItemView,
  auth: { context: true, permission: read, operatorsOnly: true },
});

const resolver: ContextResolver = {
  async resolve(request, correlation) {
    const perms = (request.headers.get("x-perms") ?? "").split(",").filter((s) => s !== "");
    if (request.headers.get("x-anon") !== null) return err(serviceError(401, "UNAUTHENTICATED", "sign in"));
    const base = createContext({
      client: ClientId.of("acme"),
      correlation,
      principal: { id: PrincipalId.of("p1"), kind: "user", permissions: perms.map((p) => permission(p)) },
    });
    return ok(request.headers.get("x-tier") === "ANCHOR" ? ({ ...base, tier: "ANCHOR" } as Context) : base);
  },
};

interface Seen {
  params?: unknown;
  query?: unknown;
  body?: unknown;
  ctx?: Context | undefined;
}

function server(seen: Seen = {}) {
  const logger = memoryLogger();
  const bounds: BoundOperation[] = [
    bind(
      getItem,
      (i) => {
        seen.params = i.params;
        seen.query = i.query;
        return ok({ id: String(i.params.id), name: "n" });
      },
      { logger },
    ),
    bind(
      createItem,
      (i) => {
        seen.body = i.body;
        seen.ctx = i.ctx;
        if (i.body.name === "taken") return err(serviceError(409, "NAME_TAKEN", "a item has this name"));
        if (i.body.name === "tea") return err(serviceError(418, "TEAPOT", "short and stout"));
        return ok(reply({ id: "7", name: i.body.name }, [["Location", "/api/items/7"], ["Set-Cookie", "a=1"], ["Set-Cookie", "b=2"]]));
      },
      { logger },
    ),
    bind(deleteItem, () => ok(undefined)),
    bind(ping, () => ok({ id: "p", name: "" })),
    bind(opsOnly, () => ok({ id: "o", name: "" })),
  ];
  const declared = [getItem, createItem, deleteItem, ping, opsOnly];
  const routes = serveOperations(declared, bounds);
  assert.equal(routes.ok, true, JSON.stringify(routes));
  const app = compileApp({ routes: routes.ok ? routes.value : [], resolver });
  assert.equal(app.ok, true);
  return { client: new TestClient(app.ok ? app.value : (undefined as never)), logger, bounds };
}

const H = { "x-perms": "items:item:read,items:item:manage", "Content-Type": "application/json" };
const body = (r: Response): Promise<unknown> => r.json();

describe("a bound route", () => {
  it("checks the permission before anything about the request is read", async () => {
    const { client } = server();
    const r = await client.send({
      method: "POST",
      path: "/api/items",
      headers: { "x-perms": "items:item:read", "Content-Type": "text/plain" },
      body: "{not even json",
    });
    assert.equal(r.status, 403);
    assert.deepEqual(await body(r), { error: "FORBIDDEN", message: "this needs the permission items:item:manage" });
  });

  it("reads the body strictly: no repeated member, no byte order mark, only UTF-8, up to the route's limit", async () => {
    const { client } = server();
    const good = '{"name":"abc","code":"ABC","qty":1}';
    const send = (body: string | Uint8Array): Promise<Response> => client.send({ method: "POST", path: "/api/items", headers: H, body });
    assert.equal((await send(good)).status, 201);
    const latin1 = new Uint8Array([...new TextEncoder().encode('{"name":"')].concat(0xe9, ...new TextEncoder().encode('","code":"ABC","qty":1}')));
    for (const bad of ['{"name":"abc","name":"abd","code":"ABC","qty":1}', `\uFEFF${good}`, latin1]) {
      const r = await send(bad);
      assert.equal(r.status, 400);
      const answer = (await r.json()) as { details: Record<string, string> };
      assert.match(Object.values(answer.details).join("|"), /^INVALID_JSON: [^|]+$/);
    }
    const over = await send(`${good}${" ".repeat(5 * 1024 * 1024)}`);
    assert.equal(over.status, 413);
  });

  it("reports a malformed query next to the other parameter errors, and ignores the query of an operation without one", async () => {
    const { client } = server();
    const r = await client.get("/api/items/x?limit=%zz", H);
    assert.equal(r.status, 400);
    const { details } = (await r.json()) as { details: Record<string, string> };
    assert.equal(details["query"], "INVALID_ENCODING: contains an invalid percent-escape");
    assert.match(details["id"] ?? "", /^INVALID: /);
    assert.equal((await client.send({ method: "DELETE", path: "/api/items/7?x=%zz", headers: H })).status, 204);
  });

  it("gives the handler the server's drain, and an in-process call the drain of its caller", async () => {
    const seen: AbortSignal[] = [];
    const inner = bind(operation({ id: "inner", method: "GET", path: "/api/inner" }), (i) => (seen.push(i.drainSignal), ok(undefined)));
    const outer = bind(operation({ id: "outer", method: "GET", path: "/api/outer" }), async (i) => {
      seen.push(i.drainSignal);
      await inner.call({ request: i.request });
      return ok(undefined);
    });
    const app = compileApp({ routes: [inner.route, outer.route] });
    assert.ok(app.ok);
    assert.equal((await new TestClient(app.value).get("/api/outer")).status, 204);
    assert.equal(seen.length, 2);
    assert.equal(seen[0], seen[1]);
    app.value.beginDrain();
    assert.equal(seen[0]?.aborted, true);
  });

  it("answers an operators-only operation to ANCHOR only, after the permission", async () => {
    const { client } = server();
    const h = { "x-perms": "items:item:read" };
    const no = await client.send({ path: "/api/ops", headers: h });
    assert.equal(no.status, 403);
    assert.deepEqual(await body(no), { error: "FORBIDDEN", message: "this is for platform operators only" });
    const noPerm = await client.send({ path: "/api/ops", headers: { "x-tier": "ANCHOR" } });
    assert.match(JSON.stringify(await body(noPerm)), /needs the permission/);
    const yes = await client.send({ path: "/api/ops", headers: { ...h, "x-tier": "ANCHOR" } });
    assert.equal(yes.status, 200);
  });

  it("collects every parameter error in one 400, before the body", async () => {
    const { client } = server();
    const r = await client.send({ path: "/api/items/abc?colour=PINK&limit=lots&status=RED&status=NOPE", headers: H });
    assert.equal(r.status, 400);
    assert.deepEqual(await body(r), {
      error: "VALIDATION",
      message: "request is invalid",
      details: {
        id: "INVALID: must be an integer",
        colour: "INVALID: must be one of: RED, GREEN, BLUE",
        limit: "INVALID: must be an integer",
        flag: "REQUIRED: is required",
        status: "INVALID: must be one of: RED, GREEN, BLUE",
      },
    });
  });

  it("hands typed parameter values to the handler, with defaults and lists", async () => {
    const seen: Seen = {};
    const { client } = server(seen);
    const r = await client.send({ path: "/api/items/5?flag=true&status=RED&status=BLUE&colour=GREEN&limit=7", headers: H });
    assert.equal(r.status, 200);
    assert.deepEqual(seen.params, { id: 5 });
    assert.deepEqual(seen.query, { colour: "GREEN", limit: 7, flag: true, status: ["RED", "BLUE"] });
    await client.send({ path: "/api/items/6?flag=false", headers: H });
    assert.deepEqual(seen.query, { limit: 20, flag: false, status: [] });
  });

  it("collects every body error, with the contract's codes and paths", async () => {
    const { client } = server();
    const r = await client.send({
      method: "POST",
      path: "/api/items",
      headers: H,
      body: JSON.stringify({
        name: "   ",
        code: "ab",
        qty: 500,
        ratio: 9,
        tags: ["toolong", "ok", "x"],
        mode: "medium",
        line: { sku: " ", quantity: 0 },
        lines: [{ sku: "a", quantity: 1 }, { sku: "", quantity: 100 }],
        free: "x",
        totals: { a: -1 },
      }),
    });
    assert.equal(r.status, 400);
    assert.deepEqual(await body(r), {
      error: "VALIDATION",
      message: "request is invalid",
      details: {
        name: "NOT_BLANK: must not be blank",
        code: "TOO_SHORT: must be at least 3 characters",
        qty: "OUT_OF_RANGE: must be between 1 and 99",
        ratio: "OUT_OF_RANGE: must be between 1.0 and 2.5",
        tags: "SIZE: must have between 1 and 2 items",
        "tags[0]": "TOO_LONG: must be at most 3 characters",
        mode: "NOT_ONE_OF: must be one of: fast, slow",
        "line.sku": "NOT_BLANK: must not be blank",
        "line.quantity": "OUT_OF_RANGE: must be between 1 and 99",
        "lines[1].sku": "NOT_BLANK: must not be blank",
        "lines[1].quantity": "OUT_OF_RANGE: must be between 1 and 99",
        free: "NOT_FREE: is taken",
        "totals.a": "OUT_OF_RANGE: must be at least 0",
      },
    });
  });

  it("checks a pattern against the whole string", async () => {
    const { client } = server();
    const r = await client.send({ method: "POST", path: "/api/items", headers: H, body: JSON.stringify({ name: "a", code: "ABc", qty: 1 }) });
    assert.deepEqual(((await body(r)) as { details: unknown }).details, { code: "PATTERN: has an invalid format" });
  });

  it("reports a missing required field, and accepts null for an optional one", async () => {
    const { client } = server();
    const r = await client.send({ method: "POST", path: "/api/items", headers: H, body: JSON.stringify({ code: "ABC", qty: 1 }) });
    assert.deepEqual(((await body(r)) as { details: unknown }).details, { name: "NOT_BLANK: must not be blank" });
    const seen: Seen = {};
    const s = server(seen);
    const ok201 = await s.client.send({ method: "POST", path: "/api/items", headers: H, body: JSON.stringify({ name: "a", code: "ABC", qty: 1, note: undefined, ratio: null }) });
    assert.equal(ok201.status, 201);
    assert.equal(Object.hasOwn(seen.body as object, "ratio"), false);
  });

  it("answers a decode failure with one INVALID_JSON error that never echoes the value", async () => {
    const { client } = server();
    const unknown = await client.send({ method: "POST", path: "/api/items", headers: H, body: JSON.stringify({ name: "a", code: "ABC", qty: 1, extra: true }) });
    assert.deepEqual(((await body(unknown)) as { details: unknown }).details, { extra: "INVALID_JSON: unknown property" });
    const wrong = await client.send({ method: "POST", path: "/api/items", headers: H, body: '{"name":"a","code":"ABC","qty":"secret-value"}' });
    const text = JSON.stringify(await body(wrong));
    assert.match(text, /"qty":"INVALID_JSON: wrong type or format"/);
    assert.doesNotMatch(text, /secret-value/);
    const frac = await client.send({ method: "POST", path: "/api/items", headers: H, body: '{"name":"a","code":"ABC","qty":1.5}' });
    assert.match(JSON.stringify(await body(frac)), /qty.*wrong type/);
    const bad = await client.send({ method: "POST", path: "/api/items", headers: H, body: "garbage" });
    assert.deepEqual(((await body(bad)) as { details: unknown }).details, { body: "INVALID_JSON: malformed JSON" });
    const empty = await client.send({ method: "POST", path: "/api/items", headers: H, body: "" });
    assert.deepEqual(((await body(empty)) as { details: unknown }).details, { body: "INVALID_JSON: unexpected end of input" });
  });

  it("refuses a body that is not JSON with 415 and one that is too large with 413", async () => {
    const { client } = server();
    const r = await client.send({ method: "POST", path: "/api/items", headers: { ...H, "Content-Type": "text/plain" }, body: "x" });
    assert.equal(r.status, 415);
    const big = operation({ id: "big", method: "POST", path: "/big", body: Rec("Big", { a: Str() }), maxBodyBytes: 8 });
    const bound = bind(big, () => ok(undefined));
    const app = compileApp({ routes: [bound.route] });
    assert.equal(app.ok, true);
    const c = new TestClient(app.ok ? app.value : (undefined as never));
    const r2 = await c.send({ method: "POST", path: "/big", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ a: "a long enough body" }) });
    assert.equal(r2.status, 413);
  });

  it("writes the status, the headers and the absent values; 204 for no response", async () => {
    const { client } = server();
    const r = await client.send({ method: "POST", path: "/api/items", headers: H, body: JSON.stringify({ name: "abc", code: "ABC", qty: 1 }) });
    assert.equal(r.status, 201);
    assert.equal(await r.text(), '{"id":"7","name":"abc"}');
    assert.equal(r.headers.get("Location"), "/api/items/7");
    assert.deepEqual(r.headers.getSetCookie(), ["a=1", "b=2"]);
    const d = await client.send({ method: "DELETE", path: "/api/items/3", headers: H });
    assert.equal(d.status, 204);
    assert.equal(await d.text(), "");
  });

  it("answers a failure as given and warns once about an undocumented status", async () => {
    const { client, logger } = server();
    const send = (name: string) =>
      client.send({ method: "POST", path: "/api/items", headers: H, body: JSON.stringify({ name, code: "ABC", qty: 1 }) });
    const taken = await send("taken");
    assert.equal(taken.status, 409);
    assert.deepEqual(await body(taken), { error: "NAME_TAKEN", message: "a item has this name" });
    assert.equal(logger.records.filter((r) => r.msg === "status is not in the document").length, 0);
    for (let i = 0; i < 3; i++) assert.equal((await send("tea")).status, 418);
    assert.equal(logger.records.filter((r) => r.msg === "status is not in the document").length, 1);
  });

  it("serves a public operation without a resolver", async () => {
    const b = bind(ping, () => ok({ id: "p", name: "" }));
    const app = compileApp({ routes: [b.route] });
    assert.equal(app.ok, true);
    const r = await new TestClient(app.ok ? app.value : (undefined as never)).send({ method: "POST", path: "/api/ping" });
    assert.equal(await r.text(), '{"id":"p","name":""}');
  });
});

describe("start-up refusals, all at once", () => {
  it("lists every problem of the operations and what was bound", () => {
    const dup1 = operation({ id: "same", method: "GET", path: "/a", response: ItemView });
    const dup2 = operation({ id: "same", method: "GET", path: "/b", response: ItemView });
    const shapeA = operation({ id: "one", method: "GET", path: "/p/{a}", params: { a: Str() }, response: ItemView });
    const shapeB = operation({ id: "two", method: "GET", path: "/p/{b}", params: { b: Str() }, response: ItemView });
    const undeclared = operation({ id: "undeclared", method: "GET", path: "/u/{x}", response: ItemView });
    const extra = operation({ id: "extra", method: "GET", path: "/e", params: { nope: Str() }, response: ItemView });
    const badId = operation({ id: "Bad_Id", method: "GET", path: "/bad", tags: ["Bad Tag"], response: ItemView, status: 204 });
    const badErr = operation({ id: "badErr", method: "GET", path: "/be", response: ItemView, errors: [{ status: 200, code: "lower", message: " " }] });
    const getBody = operation({ id: "getBody", method: "GET", path: "/gb", body: ItemBody, response: ItemView });
    const anon = operation({ id: "anon", method: "GET", path: "/anon", response: Obj({ a: Str() }) as never });
    const clash1 = operation({ id: "clash1", method: "GET", path: "/c1", response: Rec("Clash", { a: Str() }) });
    const clash2 = operation({ id: "clash2", method: "GET", path: "/c2", response: Rec("Clash", { b: Str() }) });
    const sameShape1 = operation({ id: "s1", method: "GET", path: "/s1", response: Rec("Twin", { a: Str() }) });
    const sameShape2 = operation({ id: "s2", method: "GET", path: "/s2", response: Rec("Twin", { a: Str() }) });
    const errorName = operation({ id: "errName", method: "GET", path: "/en", response: Rec("Error", { code: Str() }) });
    const badPattern = operation({ id: "badPattern", method: "POST", path: "/bp", body: Rec("BP", { a: Text({ pattern: "(?i)abc" }), b: Text({ pattern: "(" }), c: Text({ pattern: "\\pL" }) }), response: ItemView });
    const listResponse = operation({ id: "listResp", method: "GET", path: "/lr", response: Arr(Str()) as never });
    const nullLit = operation({ id: "nullLit", method: "GET", path: "/nl", response: Rec("NullLit", { a: Lit(null) }) });
    const dflt = operation({ id: "dflt", method: "GET", path: "/df", response: Rec("Df", { a: Dflt(Str(), "x") }) });
    const queryObj = operation({ id: "queryObj", method: "GET", path: "/qo", query: { q: Line as never }, response: ItemView });
    const declared = [dup1, dup2, shapeA, shapeB, undeclared, extra, badId, badErr, getBody, anon, clash1, clash2, sameShape1, sameShape2, errorName, badPattern, listResponse, nullLit, dflt, queryObj];
    const unbound = operation({ id: "unbound", method: "GET", path: "/ub", response: ItemView });
    const stranger = operation({ id: "stranger", method: "GET", path: "/st", response: ItemView });
    const bound = [dup1, shapeA, undeclared].map((o) => bind(o, () => ok({ id: "", name: "" })));
    const twice = bind(extra, () => ok({ id: "", name: "" }));
    const res = serveOperations([...declared, unbound], [...bound, twice, twice, bind(stranger, () => ok({ id: "", name: "" }))]);
    assert.equal(res.ok, false);
    const text = res.ok ? "" : res.error.problems.map((p) => p.message).join("\n");
    for (const want of [
      "same: two operations have this id",
      "two: GET /p/{b} collides with one",
      "{x} in the pattern /u/{x} is not declared",
      "path parameter 'nope' is not in the pattern /e",
      "operation id 'Bad_Id' must match [a-z][A-Za-z0-9]*",
      "tag 'Bad Tag' must match [a-z][a-z0-9-]*",
      "status 204 needs no response",
      "error code 'lower' must match [A-Z][A-Z0-9_]*",
      "error lower has status 200",
      "error lower needs a message",
      "a GET operation has no request body",
      "an anonymous object has no component name",
      "two types produce the component name Clash with different shapes",
      "two types produce the component name Error with different shapes",
      "the pattern (?i)abc cannot be documented: it uses inline flags",
      "the pattern '(' is not a valid regular expression",
      "a Unicode class",
      "a response is a record, a union or nothing",
      "a null literal is not documented",
      "a default belongs to a query parameter",
      "a query parameter is a string, an int32",
      "operation unbound is declared but not bound",
      "operation stranger is bound but was not declared",
      "operation extra is bound twice",
    ]) {
      assert.match(text, new RegExp(want.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), `missing: ${want}\n${text}`);
    }
    assert.doesNotMatch(text, /Twin/); // identical shapes under one name are one component
  });

  it("is quiet when everything is declared, bound and describable", () => {
    const b = bind(ping, () => ok({ id: "", name: "" }));
    assert.equal(serveOperations([ping], [b]).ok, true);
  });
});

describe("the in-process call", () => {
  const perms = (...p: Permission[]): Context =>
    createContext({
      client: ClientId.of("acme"),
      correlation: CorrelationId.of("corr-1"),
      principal: { id: PrincipalId.of("p"), kind: "user", permissions: p },
    });

  it("runs the permission check, the validation, the middleware and the handler", async () => {
    const order: string[] = [];
    const op = operation({
      id: "callMe",
      method: "POST",
      path: "/api/things/{id}",
      params: { id: Str() },
      query: { n: Dflt(Int32(), 3), tags: Arr(Str()) },
      body: Rec("CallBody", { a: Text({ notBlank: true }) }),
      response: Rec("CallOut", { echo: Str() }),
      auth: { context: true, permission: manage },
      middleware: [
        async (state, next) => {
          order.push(`mw ${state.matchedRoute} ${state.context?.correlation}`);
          const res = await next(state);
          res.headers.set("X-Seen", "yes");
          return res;
        },
      ],
    });
    const seen: Seen = {};
    const b = bind(op, (i) => {
      order.push("handler");
      seen.params = i.params;
      seen.query = i.query;
      return ok({ echo: `${i.params.id}/${i.query.n}/${i.body.a}` });
    });
    const good = await b.call({ context: perms(manage), path: { id: "x y" }, query: { tags: ["a", "b"] }, body: { a: "hi" } });
    assert.equal(good.status, 200);
    assert.equal(good.body, '{"echo":"x y/3/hi"}');
    assert.equal(good.headers.get("X-Seen"), "yes");
    assert.deepEqual(order, ["mw /api/things/{id} corr-1", "handler"]);
    assert.deepEqual(seen.query, { n: 3, tags: ["a", "b"] });

    const forbidden = await b.call({ context: perms(read), path: { id: "x" }, body: { a: "hi" } });
    assert.equal(forbidden.status, 403);
    assert.match(forbidden.body, /this needs the permission items:item:manage/);
    assert.equal(order.length, 3); // middleware ran, the handler did not

    const invalid = await b.call({ context: perms(manage), path: { id: "x", extra: 1 }, query: { n: "abc", other: 1, tags: [{}] }, body: { a: " ", z: 1 } });
    assert.equal(invalid.status, 400);
    assert.deepEqual((JSON.parse(invalid.body) as { details: unknown }).details, {
      extra: "INVALID: is not a path parameter of this operation",
      other: "INVALID: is not a query parameter of this operation",
      tags: "INVALID: must be a string, a number or a boolean",
      n: "INVALID: must be an integer",
    });
    const badBody = await b.call({ context: perms(manage), path: { id: "x" }, body: { a: " " } });
    assert.deepEqual((JSON.parse(badBody.body) as { details: unknown }).details, { a: "NOT_BLANK: must not be blank" });
    const noBody = await b.call({ context: perms(manage), path: { id: "x" } });
    assert.deepEqual((JSON.parse(noBody.body) as { details: unknown }).details, { body: "NOT_NULL: is required" });
    const noContext = await b.call({ path: { id: "x" }, body: { a: "q" } });
    assert.equal(noContext.status, 401);
  });

  it("maps a thrown error and drops a response over the limit", async () => {
    const op = operation({ id: "boom", method: "GET", path: "/boom", response: ItemView });
    const logger = memoryLogger();
    const b = bind(op, () => {
      throw new Error("secret detail");
    }, { logger });
    const r = await b.call({});
    assert.equal(r.status, 500);
    assert.equal(r.body, '{"error":"INTERNAL","message":"internal error"}');
    const big = bind(op, () => ok({ id: "x".repeat(100), name: "" }));
    const t = await big.call({ maxResponseBytes: 10 });
    assert.equal(t.tooLarge, true);
    assert.equal(t.body, "");
    assert.equal(t.status, 200);
  });

  it("answers 204 and an operators-only refusal", async () => {
    const op = operation({ id: "gone", method: "DELETE", path: "/g", auth: { context: true, permission: manage, operatorsOnly: true } });
    const b = bind(op, () => ok(undefined));
    assert.equal((await b.call({ context: perms(manage) })).status, 403);
    const anchor = { ...perms(manage), tier: "ANCHOR" } as Context;
    const r = await b.call({ context: anchor });
    assert.equal(r.status, 204);
    assert.equal(r.body, "");
  });
});

describe("the check hook of @seroni/schema", () => {
  it("validates my kinds inside a plain Obj and Arr, with the contract's codes", () => {
    const s = Obj({ a: Text({ notBlank: true }), b: Arr(Int32({ minimum: 1 })), c: Opt(DateTime()) });
    assert.equal(validateSchema(s, { a: "x", b: [1] }).ok, true);
    const bad = validateSchema(s, { a: " ", b: [0] });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.deepEqual(bad.error.map((i) => [i.path, i.code]), [["a", "NOT_BLANK"], ["b[0]", "OUT_OF_RANGE"]]);
    // a decode failure is the one issue
    const wrong = validateSchema(s, { a: " ", b: [0], c: "nope" });
    assert.ok(!wrong.ok && JSON.stringify(wrong.error.map((i) => [i.path, i.code])) === '[["c","INVALID_JSON"]]');
  });
});

describe("a record that contains itself", () => {
  interface NodeT {
    readonly name: string;
    readonly children: readonly NodeT[];
  }
  const NodeS = Rec("TreeNode", { name: Str(), children: Arr(Lazy((): never => NodeS as never)) }) as never;

  it("is one component and validates at depth", async () => {
    const op = operation({ id: "tree", method: "POST", path: "/tree", body: NodeS, response: NodeS });
    const b = bind(op, (i) => ok(i.body as never));
    const ok1 = await b.call({ body: { name: "a", children: [{ name: "b", children: [] }] } });
    assert.equal(ok1.status, 200);
    const bad = await b.call({ body: { name: "a", children: [{ name: "b", children: [{ name: 3, children: [] }] }] } });
    assert.match(bad.body, /children\[0\]\.children\[0\]\.name/);
    const { buildDocument } = await import("../src/index.ts");
    const doc = buildDocument({ info: { title: "t", version: "1" }, operations: [op] });
    assert.equal(doc.ok, true);
    assert.equal(doc.ok && (doc.value.match(/"TreeNode": \{/g) ?? []).length, 1);
  });

  it("a Disc rejects an unknown or missing discriminator", async () => {
    const S = Disc("Sh", "kind", { a: Rec("ShA", { x: Int32() }), b: Rec("ShB", { y: Str() }) });
    const op = operation({ id: "disc", method: "POST", path: "/d", body: S, response: S });
    const b = bind(op, (i) => ok(i.body as never));
    assert.equal((await b.call({ body: { kind: "a", x: 1 } })).body, '{"kind":"a","x":1}');
    assert.match((await b.call({ body: { kind: "c" } })).body, /"kind":"INVALID_JSON: wrong type or format"/);
    assert.match((await b.call({ body: { x: 1 } })).body, /"kind":"INVALID_JSON/);
    assert.match((await b.call({ body: { kind: "a", x: 1, y: "no" } })).body, /"y":"INVALID_JSON: unknown property"/);
    void ({} as NodeT);
  });
});

describe("operation groups", () => {
  const StaleErr = { status: 409, code: "STALE", message: "changed by someone else" };
  const NotFoundErr = { status: 404, code: "BOX_NOT_FOUND", message: "there is no such box" };
  const mw1 = async (s: never, n: (s: never) => Promise<Response>): Promise<Response> => n(s);
  const boxes = group({ prefix: "/api/boxes", tags: ["boxes"], auth: { context: true, permission: read }, errors: [StaleErr] });
  const box = boxes.group({ prefix: "/{id}", params: { id: Str() }, errors: [NotFoundErr] });

  const listBoxes = operation({ id: "listBoxes", method: "GET", at: boxes.at(""), response: ItemView });
  const getBox = operation({ id: "getBox", method: "GET", at: box.at(""), tags: ["extra", "boxes"], response: ItemView });
  const openBox = operation({
    id: "openBox",
    method: "POST",
    at: box.at("/open"),
    body: Rec("OpenBody", { a: Str() }),
    response: ItemView,
    auth: { context: true, permission: manage },
    errors: [{ status: 409, code: "STALE", message: "opened by someone else" }],
  });

  it("takes its prefix and defaults", () => {
    assert.deepEqual([listBoxes.path, getBox.path, openBox.path], ["/api/boxes", "/api/boxes/{id}", "/api/boxes/{id}/open"]);
    assert.deepEqual([listBoxes.permission, getBox.permission, openBox.permission], [read, read, manage]);
    assert.deepEqual([listBoxes.group, openBox.group], ["/api/boxes", "/api/boxes/{id}"]);
    assert.deepEqual(getBox.tags, ["boxes", "extra"]);
    assert.equal(getBox.secured, true);
    assert.deepEqual(listBoxes.problems, []);
  });

  it("documents the group's tags and errors, and an operation's error replaces the group's", () => {
    const r = serveOperations([listBoxes, getBox, openBox], []);
    assert.equal(r.ok, false); // unbound: the message names the group
    const text = r.ok ? "" : r.error.problems.map((p) => p.message).join("\n");
    assert.match(text, /operation openBox of the group \/api\/boxes\/\{id\} is declared but not bound: is the build of the module that declares it called\?/);
    const doc = JSON.stringify(
      JSON.parse(
        (() => {
          const d = emitFor([listBoxes, getBox, openBox]);
          return d;
        })(),
      ),
    );
    assert.match(doc, /"\/api\/boxes\/\{id\}\/open"/);
    assert.equal((doc.match(/changed by someone else/g) ?? []).length, 2);
    assert.match(doc, /opened by someone else/);
    assert.match(doc, /there is no such box/);
  });

  it("types and parses the group's prefix parameters in the handler", async () => {
    let id = "";
    const b = bind(getBox, (i) => {
      id = i.params.id;
      return ok({ id, name: "" });
    });
    const r = await b.call({ context: createContext({ client: ClientId.of("a"), correlation: CorrelationId.of("c"), principal: { id: PrincipalId.of("p"), kind: "user", permissions: [read] } }), path: { id: "b7" } });
    assert.equal(r.status, 200);
    assert.equal(id, "b7");
  });

  it("a nested group is unchanged when its parent is extended later", () => {
    const parent = group({ prefix: "/api/p" });
    const child = parent.group({ prefix: "/c" });
    parent.group({ prefix: "/later", tags: ["later"], auth: { context: true, permission: manage } });
    const op = operation({ id: "child", method: "GET", at: child.at(""), response: ItemView });
    assert.equal(op.path, "/api/p/c");
    assert.equal(op.permission, undefined);
    assert.equal(op.secured, false);
  });

  it("a write never takes the group's permission: one that states none is a start-up problem", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
      const op = operation({ id: "sealBox", method, at: box.at("/seal"), response: ItemView });
      assert.equal(op.permission, undefined);
      assert.deepEqual(op.problems, [
        `${method} /api/boxes/{id}/seal is a write in a group with the permission ${read}, and a write states its own: add auth: { context: true, permission } to it`,
      ]);
      const served = serveOperations([op], [bind(op, () => ok({ id: "", name: "" }))]);
      assert.equal(served.ok, false);
    }
    const free = group({ prefix: "/api/free", auth: { context: true } });
    assert.deepEqual(operation({ id: "freeWrite", method: "POST", at: free.at(""), response: ItemView }).problems, []);
  });

  it("an operation cannot lift the group's operators-only", () => {
    const ops = group({ prefix: "/api/ops", auth: { context: true, operatorsOnly: true } });
    const op = operation({ id: "opsX", method: "GET", at: ops.at("/x"), response: ItemView, auth: { context: true, permission: read } });
    assert.equal(op.operatorsOnly, true);
  });

  it("applies the group's middleware outside the operation's and its body limit", async () => {
    const order: string[] = [];
    const g = group({
      prefix: "/api/small",
      maxBodyBytes: 8,
      middleware: [async (s, n) => (order.push("group"), n(s))],
    });
    const op = operation({
      id: "small",
      method: "POST",
      at: g.at("/items"),
      body: Rec("SmallBody", { a: Str() }),
      middleware: [async (s, n) => (order.push("own"), n(s))],
    });
    assert.equal(op.maxBodyBytes, 8);
    const b = bind(op, () => ok(undefined));
    const app = compileApp({ routes: [b.route] });
    const c = new TestClient(app.ok ? app.value : (undefined as never));
    const send = (body: string): Promise<Response> =>
      c.send({ method: "POST", path: "/api/small/items", headers: { "Content-Type": "application/json" }, body });
    // the declared length is refused before any middleware runs
    assert.equal((await send(JSON.stringify({ a: "long enough" }))).status, 413);
    assert.deepEqual(order, []);
    assert.equal((await send('{"a":""}')).status, 204);
    assert.deepEqual(order, ["group", "own"]);
    void mw1;
  });

  it("mistakes are start-up problems, never throws", () => {
    const bad = group({ prefix: "api/bad/" });
    const noSlash = operation({ id: "badGroup", method: "GET", at: bad.at("x"), response: ItemView });
    const undeclaredParam = operation({ id: "thing", method: "GET", at: group({ prefix: "/api/{thing}" }).at(""), response: ItemView });
    const unbound = operation({ id: "unboundBox", method: "GET", at: boxes.at("/unbound"), response: ItemView });
    const ok1 = bind(noSlash, () => ok({ id: "", name: "" }));
    const ok2 = bind(undeclaredParam, () => ok({ id: "", name: "" }));
    const r = serveOperations([noSlash, undeclaredParam, unbound], [ok1, ok2]);
    assert.equal(r.ok, false);
    const text = r.ok ? "" : r.error.problems.map((p) => p.message).join("\n");
    for (const want of [
      "group prefix 'api/bad/' must start with /",
      "the suffix 'x' given to at must be empty or start with /",
      "{thing} in the pattern /api/{thing} is not declared",
      "operation unboundBox of the group /api/boxes is declared but not bound",
    ]) {
      assert.ok(text.includes(want), `missing ${want} in\n${text}`);
    }
  });

  it("the zero group is a root with no defaults", () => {
    const root = group();
    const op = operation({ id: "root", method: "GET", at: root.at("/api/root"), response: ItemView });
    assert.equal(op.path, "/api/root");
    assert.equal(op.group, "");
    assert.deepEqual(op.tags, []);
  });

  it("route({ at }) takes the group's prefix, permission, params and reports mistakes at start-up", () => {
    const r = route({
      method: "GET",
      at: box.at("/raw"),
      handler: (_req, c) => {
        const id: string = c.params.id;
        return new Response(id);
      },
    });
    assert.equal(r.path, "/api/boxes/{id}/raw");
    assert.deepEqual(r.auth, { context: true, permission: read });
    const bad = route({ method: "GET", at: group({ prefix: "/x/{y}" }).at("z"), handler: () => new Response("") });
    const app = compileApp({ routes: [bad], resolver });
    assert.equal(app.ok, false);
    const text = app.ok ? "" : JSON.stringify(app.error);
    assert.match(text, /must be empty or start with/);
    assert.match(text, /\{y\} in the prefix \/x\/\{y\} is not declared/);
  });
});

import { buildDocument } from "../src/index.ts";
function emitFor(ops: Parameters<typeof buildDocument>[0]["operations"]): string {
  const r = buildDocument({ info: { title: "t", version: "1" }, operations: ops, security: [{ name: "bearer", scheme: { kind: "bearer", format: "JWT" } }] });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.ok ? r.value : "";
}

describe("the in-process call span", () => {
  it("makes an INTERNAL span `call {METHOD} {pattern}` with the route and the status, failed from 500", async () => {
    const { withActiveSpan } = await import("@seroni/core");
    interface Rec2 { kind: string; name: string; attrs: Record<string, unknown>; failed: boolean; ended: boolean }
    const recs: Rec2[] = [];
    const fake = (kind: string, name: string, attrs: Record<string, unknown> | undefined): import("@seroni/core").ActiveSpan => {
      const rec: Rec2 = { kind, name, attrs: { ...attrs }, failed: false, ended: false };
      recs.push(rec);
      return {
        isRecording: () => true,
        startChild: (k, n, a) => fake(k, n, a),
        startLinkedRoot: (k, n, a) => fake(k, n, a),
        setAttributes: (a) => void Object.assign(rec.attrs, a),
        recordEvent: () => {},
        rename: () => {},
        markFailed: () => void (rec.failed = true),
        trustCaller: () => {},
        markStream: () => {},
        carrier: () => undefined,
        end: () => void (rec.ended = true),
      };
    };
    const ok200 = bind(ping, () => ok({ id: "p", name: "" }));
    const boom = bind(ping, () => {
      throw new Error("boom");
    });
    const root = fake("SERVER", "root", undefined);
    await withActiveSpan(root, async () => {
      assert.equal((await ok200.call({})).status, 200);
      assert.equal((await boom.call({})).status, 500);
    });
    const calls = recs.filter((r) => r.name === "call POST /api/ping");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map((c) => [c.kind, c.attrs["http.route"], c.attrs["http.response.status_code"], c.failed, c.ended]), [
      ["INTERNAL", "/api/ping", 200, false, true],
      ["INTERNAL", "/api/ping", 500, true, true],
    ]);
  });
});
