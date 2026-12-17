import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { problem, type HttpMiddleware } from "@seroni/http";
import { serviceError } from "@seroni/core";
import { MemoryRateLimiter, KeyResolvers, policyFromMs, rateLimitMiddleware } from "@seroni/ratelimit";
import { FakeClock } from "@seroni/testing";
import {
  DOOR,
  ISSUER,
  RESOURCE,
  all,
  call,
  jwt,
  modern,
  noDoor,
  old,
  reader,
  result,
  rpcError,
  send,
  startRig,
  textOf,
  token,
  toolNames,
  type Rig,
} from "./rig.ts";

async function mustStart(o: Parameters<typeof startRig>[0] = {}): Promise<Rig> {
  const r = await startRig(o);
  assert.equal(r.ok, true, r.ok ? "" : r.problems.join("\n"));
  if (!r.ok) throw new Error("not started");
  return r.rig;
}

const CHALLENGE = 'resource_metadata="https://things.example.com/.well-known/oauth-protected-resource/mcp"';

describe("a full client session over real HTTP", () => {
  let rig: Rig;
  before(async () => {
    rig = await mustStart();
  });
  after(() => rig.stop());

  it("initializes, lists and calls as a signed-in caller (the older revisions)", async () => {
    const t = all();
    const init = await old(rig, t, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
    assert.equal(init.status, 200);
    assert.equal(
      init.body,
      '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"things","version":"1.2.3"},"instructions":"Things is a list of things."}}',
    );
    assert.equal(init.headers.get("Mcp-Session-Id"), null);
    assert.equal(init.headers.get("Content-Type"), "application/json");
    const note = await send(rig, "POST", "/mcp", t, '{"jsonrpc":"2.0","method":"notifications/initialized"}');
    assert.equal(note.status, 202);
    assert.equal(note.body, "");
    const list = result(await old(rig, t, "tools/list"));
    assert.deepEqual(toolNames(list), ["list_things", "get_thing", "create_thing", "delete_thing", "big_thing"]);
    assert.equal(list["resultType"], undefined);
    assert.equal(list["ttlMs"], undefined);
    const called = await send(
      rig,
      "POST",
      "/mcp",
      t,
      '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"get_thing","arguments":{"thingId":"th 1/x"}}}',
      { "X-Correlation-Id": "corr-42" },
    );
    assert.equal(called.json?.["id"], 7);
    const res = result(called);
    const want = '{"id":"th 1/x","name":"A thing","tags":[{"label":"blue"}]}';
    assert.equal(textOf(res), want);
    assert.equal(JSON.stringify(res["structuredContent"]), want);
    assert.equal(res["isError"], undefined);
    // the operation ran as the caller, with the request's correlation id
    assert.equal(rig.seen.principal, "svc_agent1");
    assert.equal(rig.seen.correlation, "corr-42");
    assert.equal(rig.seen.auth, `Bearer ${t}`);
  });

  it("serves the stateless revision with no handshake", async () => {
    const t = reader();
    const d = await modern(rig, t, "server/discover");
    assert.equal(
      d.body,
      '{"jsonrpc":"2.0","id":"a","result":{"resultType":"complete","supportedVersions":["2026-07-28","2025-11-25","2025-06-18","2025-03-26"],"capabilities":{"tools":{}},"instructions":"Things is a list of things.","ttlMs":300000,"cacheScope":"public","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"things","version":"1.2.3"}}}}',
    );
    const list = result(await modern(rig, t, "tools/list"));
    assert.equal(list["resultType"], "complete");
    assert.equal(list["cacheScope"], "private");
    assert.equal(list["ttlMs"], 300000);
    assert.deepEqual(toolNames(list), ["list_things", "get_thing", "big_thing"]);
    const res = result(await modern(rig, t, "tools/call", "get_thing", { name: "get_thing", arguments: { thingId: "th_9" } }));
    assert.equal(res["resultType"], "complete");
    assert.match(textOf(res), /"th_9"/);
    // the tool's name may be mirrored in the Base64 form
    const b64 = await send(
      rig,
      "POST",
      "/mcp",
      t,
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_thing","arguments":{"thingId":"th_9"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}',
      { "Mcp-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "=?base64?Z2V0X3RoaW5n?=" },
    );
    assert.equal(result(b64)["resultType"], "complete");
  });

  it("describes a tool from its operation: schemas, defs and annotations", async () => {
    const list = result(await old(rig, all(), "tools/list"))["tools"] as Record<string, unknown>[];
    assert.equal(list.length, 5);
    assert.equal(
      JSON.stringify(list[0]),
      '{"name":"list_things","title":"List things","description":"List the client\'s things, optionally by status and label.",' +
        '"inputSchema":{"type":"object","properties":{"status":{"type":"string","enum":["OPEN","CLOSED"]},"limit":{"type":"integer","format":"int32","default":50},"label":{"type":"array","items":{"type":"string"}}},"additionalProperties":false},' +
        '"outputSchema":{"type":"object","properties":{"items":{"type":"array","items":{"$ref":"#/$defs/Thing"}}},"required":["items"],"additionalProperties":false,' +
        '"$defs":{"Tag":{"type":"object","properties":{"label":{"type":"string"}},"required":["label"],"additionalProperties":false},' +
        '"Thing":{"type":"object","properties":{"id":{"type":"string"},"name":{"type":"string"},"tags":{"type":"array","items":{"$ref":"#/$defs/Tag"}}},"required":["id","name","tags"],"additionalProperties":false}}},' +
        '"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false}}',
    );
    const create = JSON.stringify(list[2]);
    assert.ok(create.includes('"inputSchema":{"type":"object","properties":{"body":{"$ref":"#/$defs/CreateBody"}},"required":["body"],"additionalProperties":false,"$defs":{"CreateBody":'));
    assert.ok(create.endsWith('"annotations":{"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":false}}'));
    const del = JSON.stringify(list[3]);
    assert.ok(del.includes('"inputSchema":{"type":"object","properties":{"thingId":{"type":"string"}},"required":["thingId"],"additionalProperties":false}'));
    assert.ok(!del.includes("outputSchema"));
    assert.ok(del.endsWith('"annotations":{"readOnlyHint":false,"destructiveHint":true,"idempotentHint":true,"openWorldHint":false}}'));
    // the schema is not in components form
    assert.ok(!JSON.stringify(list).includes("#/components/"));
  });

  it("the mcp-tools command prints what a caller holding every permission is listed", async () => {
    const out: string[] = [];
    const code = await rig.declared.toolsCommand({ stdout: (s) => void out.push(s) }).run([]);
    assert.equal(code, 0);
    const printed = JSON.parse(out.join("")) as { tools: unknown[] };
    const listed = result(await old(rig, all(), "tools/list"))["tools"];
    assert.deepEqual(printed.tools, listed);
    assert.ok(out.join("").startsWith('{\n\t"tools": [\n\t\t{'));
    assert.ok(out.join("").endsWith("}\n"));
  });
});

describe("a caller without the permission", () => {
  let rig: Rig;
  before(async () => {
    rig = await mustStart();
  });
  after(() => rig.stop());

  it("neither sees the tool nor can call it", async () => {
    const r = reader();
    assert.deepEqual(toolNames(result(await old(rig, r, "tools/list"))), ["list_things", "get_thing", "big_thing"]);
    assert.deepEqual(toolNames(result(await old(rig, all(), "tools/list")))[2], "create_thing");
    const before = rig.seen.ran;
    const refused = await old(rig, r, "tools/call", { name: "create_thing", arguments: { body: { name: "x", tags: [] } } });
    assert.equal(refused.status, 403);
    assert.equal(
      refused.headers.get("WWW-Authenticate"),
      `Bearer error="insufficient_scope", scope="things:thing:manage", ${CHALLENGE}`,
    );
    assert.equal(rig.seen.ran, before, "the operation did not run");
    // the modern rules refuse the same way
    const m = await modern(rig, r, "tools/call", "delete_thing", { name: "delete_thing", arguments: { thingId: "a" } });
    assert.equal(m.status, 403);
    assert.equal(rig.seen.ran, before);
  });

  it("the endpoint's own permission is required on every method", async () => {
    const a = await old(rig, noDoor(), "tools/list");
    assert.equal(a.status, 403);
    assert.equal(a.headers.get("WWW-Authenticate"), `Bearer error="insufficient_scope", scope="${DOOR}", ${CHALLENGE}`);
    assert.equal((await old(rig, noDoor(), "ping")).status, 403);
  });
});

describe("a tool call that fails", () => {
  let rig: Rig;
  before(async () => {
    rig = await mustStart();
  });
  after(() => rig.stop());

  it("a refusal of the operation is a tool error carrying its envelope", async () => {
    const t = all();
    const res = await call(rig, t, "get_thing", { thingId: "missing" });
    assert.equal(res["isError"], true);
    assert.equal(textOf(res), '{"error":"THING_NOT_FOUND","message":"there is no such thing"}');
    assert.equal(res["structuredContent"], undefined);
  });

  it("validation: the operation's own, and the adapter's in the same form", async () => {
    const t = all();
    const cases: [string, unknown, string][] = [
      ["create_thing", { body: { name: " ", tags: [] } }, '{"error":"VALIDATION","message":"request is invalid","details":{"name":'],
      ["list_things", { limit: "many" }, '{"error":"VALIDATION","message":"request is invalid","details":{"limit":"INVALID: must be an integer"}}'],
      [
        "list_things",
        { status: "LOST" },
        '{"error":"VALIDATION","message":"request is invalid","details":{"status":"INVALID: must be one of: OPEN, CLOSED"}}',
      ],
      ["create_thing", {}, '{"error":"VALIDATION","message":"request is invalid","details":{"body":"REQUIRED: is required"}}'],
      ["get_thing", {}, '{"error":"VALIDATION","message":"request is invalid","details":{"thingId":"REQUIRED: is required"}}'],
      [
        "get_thing",
        { thingId: { a: 1 } },
        '{"error":"VALIDATION","message":"request is invalid","details":{"thingId":"INVALID: must be a string, a number or a boolean"}}',
      ],
      [
        "get_thing",
        { thingId: "x", extra: 1, body: {} },
        '{"error":"VALIDATION","message":"request is invalid","details":{"body":"UNKNOWN: the tool takes no such argument","extra":"UNKNOWN: the tool takes no such argument"}}',
      ],
      [
        "list_things",
        { label: [["a"]] },
        '{"error":"VALIDATION","message":"request is invalid","details":{"label":"INVALID: must be a list of strings, numbers or booleans"}}',
      ],
    ];
    for (const [tool, args, want] of cases) {
      const res = await call(rig, t, tool, args);
      assert.equal(res["isError"], true, `${tool} ${JSON.stringify(args)}`);
      assert.ok(textOf(res).startsWith(want), `${tool} ${JSON.stringify(args)}: ${textOf(res)}`);
      assert.equal(res["structuredContent"], undefined);
    }
    // an unknown property of the body is the operation's refusal, with the field named
    const unknown = await call(rig, t, "create_thing", { body: { name: "x", tags: [], colour: "red" } });
    assert.equal(unknown["isError"], true);
    assert.match(textOf(unknown), /"colour"/);
    const before = rig.seen.ran;
    await call(rig, t, "get_thing", {});
    assert.equal(rig.seen.ran, before, "an argument the adapter refuses never reaches the operation");
  });

  it("an internal failure says nothing of its cause", async () => {
    const res = await call(rig, reader(), "get_thing", { thingId: "broken" });
    assert.equal(res["isError"], true);
    assert.equal(textOf(res), '{"error":"INTERNAL","message":"internal error"}');
    const lines = rig.logs.records.filter((r) => r.msg === "tool call" && r.fields["tool"] === "get_thing" && r.fields["status"] === 500);
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.fields["error_code"], "INTERNAL");
    assert.equal(lines[0]?.fields["operation"], "getThing");
    assert.ok(!JSON.stringify(rig.logs.records).includes("broken"), "an argument is in the log");
  });

  it("a writing tool sends its body; a 204 is one text block", async () => {
    const t = all();
    const made = await call(rig, t, "create_thing", { body: { name: "Lamp", tags: [{ label: "new" }] } });
    assert.equal(textOf(made), '{"id":"th_new","name":"Lamp","tags":[{"label":"new"}]}');
    const gone = await call(rig, t, "delete_thing", { thingId: "th_1" });
    assert.equal(textOf(gone), "Done. The operation returned no content.");
    assert.equal(gone["structuredContent"], undefined);
    assert.equal(gone["isError"], undefined);
  });

  it("query arguments become the query; the default applies when absent", async () => {
    const t = reader();
    const res = await call(rig, t, "list_things", { limit: 1, label: ["a b", "c&d"], status: "OPEN" });
    assert.equal(textOf(res), '{"items":[{"id":"th_1","name":"a b+c&d","tags":[]}]}');
    assert.equal(rig.seen.query, "status=OPEN&limit=1&label=a+b&label=c%26d");
    const dflt = await result(await old(rig, t, "tools/call", { name: "list_things" }));
    assert.match(textOf(dflt), /"th_2"/);
  });
});

describe("limits", () => {
  it("a result over mcp.max-result-bytes is not returned (and says a write happened)", async () => {
    const rig = await mustStart({ big: 5000, env: { MCP_MAX_RESULT_BYTES: "2048" } });
    try {
      const res = await call(rig, reader(), "big_thing", {});
      assert.equal(res["isError"], true);
      assert.ok(
        textOf(res).startsWith('{"error":"RESULT_TOO_LARGE","message":"the result is larger than 2048 bytes and was not returned'),
        textOf(res),
      );
    } finally {
      await rig.stop();
    }
  });

  it("the endpoint's limit refuses with 429 and Retry-After; each principal has its own budget", async () => {
    const limiter = MemoryRateLimiter.create("mcp", policyFromMs(2, 3_600_000, 2), { clock: new FakeClock() });
    const limit = rateLimitMiddleware({ limiter, keyResolver: KeyResolvers.principal() });
    const rig = await mustStart({ limit });
    try {
      const a = reader();
      for (let i = 0; i < 2; i++) assert.equal((await old(rig, a, "ping")).status, 200);
      const over = await old(rig, a, "ping");
      assert.equal(over.status, 429);
      assert.ok(over.headers.get("Retry-After"));
      assert.match(over.body, /RATE_LIMITED/);
      const other = await old(rig, token([DOOR], { sub: "svc_agent2" }), "ping");
      assert.equal(other.status, 200);
    } finally {
      await rig.stop();
    }
  });

  it("an operation's own limit applies to the tool call and says when to retry", async () => {
    const rig = await mustStart({ limited: true });
    try {
      const t = token([DOOR, "things:thing:read"], { sub: "svc_limited1" });
      const first = await call(rig, t, "limited_things", {});
      assert.equal(first["isError"], undefined, JSON.stringify(first));
      const second = await call(rig, t, "limited_things", {});
      assert.equal(second["isError"], true);
      assert.equal(textOf(second), '{"error":"RATE_LIMITED","message":"too many requests"}');
      assert.match(textOf(second, 1), /^Retry after \d+ seconds\.$/);
    } finally {
      await rig.stop();
    }
  });
});

describe("signing in", () => {
  let rig: Rig;
  before(async () => {
    rig = await mustStart();
  });
  after(() => rig.stop());

  it("an unauthenticated request is 401 with the challenge, whatever else it carries", async () => {
    const list = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
    const cases: Record<string, () => Promise<Awaited<ReturnType<typeof send>>>> = {
      "no credentials": () => send(rig, "POST", "/mcp", undefined, list),
      "a cookie": () => send(rig, "POST", "/mcp", undefined, list, { Cookie: "session=abc" }),
      basic: () => send(rig, "POST", "/mcp", undefined, list, { Authorization: "Basic YTpi" }),
      "a bad token": () => send(rig, "POST", "/mcp", "stolen", list),
      "a token signed by nobody we know": () => send(rig, "POST", "/mcp", `${all().slice(0, -4)}AAAA`, list),
    };
    for (const [name, run] of Object.entries(cases)) {
      const a = await run();
      assert.equal(a.status, 401, name);
      assert.equal(a.headers.get("WWW-Authenticate"), `Bearer ${CHALLENGE}`, name);
      assert.match(a.body, /UNAUTHENTICATED|INVALID_TOKEN/, name);
    }
  });

  it("only a token issued for the endpoint opens it, and it opens nothing else", async () => {
    const forPlatform = token([DOOR, "things:thing:read"], { aud: ISSUER });
    const a = await old(rig, forPlatform, "tools/list");
    assert.equal(a.status, 401);
    assert.equal(a.headers.get("WWW-Authenticate"), `Bearer ${CHALLENGE}`);
    const other = await old(rig, token([DOOR], { aud: "https://other.example.com/mcp" }), "tools/list");
    assert.equal(other.status, 401);
    const spelled = await old(rig, token([DOOR], { aud: "https://things.example.com/mcp/" }), "tools/list");
    assert.equal(spelled.status, 401);
    const array = await old(rig, token([DOOR], { aud: [ISSUER, RESOURCE] }), "tools/list");
    assert.equal(array.status, 200);
    // a token issued for the endpoint opens no other route of the application
    const route = await send(rig, "GET", "/api/things", reader());
    assert.equal(route.status, 401);
    // and the platform's own does
    const own = await send(rig, "GET", "/api/things", token(["things:thing:read"], { aud: ISSUER }));
    assert.equal(own.status, 200);
  });

  it("an expired token and a token that is not for an API are refused", async () => {
    assert.equal((await old(rig, token([DOOR], { exp: 1_760_000_000 - 3600 }), "ping")).status, 401);
    assert.equal((await old(rig, token([DOOR], { token_use: "id" }), "ping")).status, 401);
  });

  it("the protected resource metadata needs no token", async () => {
    const want =
      '{"resource":"https://things.example.com/mcp","authorization_servers":["https://platform.example.com"],' +
      '"scopes_supported":["things:admin:mcp:call","things:thing:read","things:thing:manage"],"bearer_methods_supported":["header"],"resource_name":"things"}';
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const a = await send(rig, "GET", path, undefined);
      assert.equal(a.status, 200, path);
      assert.equal(a.body, want, path);
    }
  });

  it("the transition setting accepts a token issued for the platform, and says so once", async () => {
    const r2 = await mustStart({ env: { MCP_ACCEPT_ISSUER_AUDIENCE: "true" } });
    try {
      const forPlatform = token([DOOR, "things:thing:read"], { aud: ISSUER });
      assert.equal((await old(r2, forPlatform, "tools/list")).status, 200);
      assert.equal((await old(r2, forPlatform, "tools/list")).status, 200);
      const warns = r2.logs.records.filter((r) => r.level === "warn");
      assert.equal(warns.length, 1);
      assert.ok(warns[0]?.msg.includes("mcp.accept-issuer-audience"), "the warning names the setting");
      assert.equal(warns[0]?.fields["resource"], RESOURCE);
      assert.ok(!JSON.stringify(warns).includes(forPlatform), "no token data");
      // still never another resource
      assert.equal((await old(r2, token([DOOR], { aud: "https://other.example.com/mcp" }), "tools/list")).status, 401);
    } finally {
      await r2.stop();
    }
  });
});

describe("a cross-origin request", () => {
  let rig: Rig;
  before(async () => {
    rig = await mustStart({ env: { MCP_ALLOWED_ORIGINS: "https://agent.example.com" } });
  });
  after(() => rig.stop());

  it("is refused unless its origin is allowed; a request with no Origin is served", async () => {
    const ping = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
    const bad = await send(rig, "POST", "/mcp", all(), ping, { Origin: "https://evil.example.com" });
    assert.equal(bad.status, 403);
    assert.match(bad.body, /ORIGIN_NOT_ALLOWED/);
    assert.equal((await send(rig, "POST", "/mcp", all(), ping, { Origin: "https://agent.example.com" })).status, 200);
    assert.equal((await send(rig, "POST", "/mcp", all(), ping)).status, 200);
    // the origin is checked before the token: an anonymous cross-origin call learns nothing
    assert.equal((await send(rig, "POST", "/mcp", undefined, ping, { Origin: "https://evil.example.com" })).status, 403);
    // the guard acts on the endpoint only
    assert.equal((await send(rig, "GET", "/api/things", token(["things:thing:read"], { aud: ISSUER }), undefined, { Origin: "https://evil.example.com" })).status, 200);
  });

  it("with no allowed origins (the default) every Origin is refused", async () => {
    const r2 = await mustStart();
    try {
      const a = await send(r2, "POST", "/mcp", all(), '{"jsonrpc":"2.0","id":1,"method":"ping"}', { Origin: "https://agent.example.com" });
      assert.equal(a.status, 403);
    } finally {
      await r2.stop();
    }
  });
});

describe("the protocol", () => {
  let rig: Rig;
  before(async () => {
    rig = await mustStart();
  });
  after(() => rig.stop());

  it("older revisions: version negotiation, ping, notifications, unknown methods", async () => {
    const t = reader();
    const v = result(await old(rig, t, "initialize", { protocolVersion: "2024-11-05" }));
    assert.equal(v["protocolVersion"], "2025-11-25");
    assert.equal((await old(rig, t, "ping")).body, '{"jsonrpc":"2.0","id":1,"result":{}}');
    const unknown = await old(rig, t, "resources/list");
    assert.equal(unknown.status, 200);
    assert.equal(rpcError(unknown).code, -32601);
    const badVersion = await send(rig, "POST", "/mcp", t, '{"jsonrpc":"2.0","id":1,"method":"ping"}', { "Mcp-Protocol-Version": "1999-01-01" });
    assert.equal(badVersion.status, 400);
    assert.equal((await send(rig, "POST", "/mcp", t, '{"jsonrpc":"2.0","id":1,"result":{}}')).status, 202);
    const cursor = await old(rig, t, "tools/list", { cursor: "" });
    assert.equal(cursor.status, 200);
    assert.deepEqual([rpcError(cursor).code, rpcError(cursor).message], [-32602, "Invalid cursor"]);
  });

  it("the stateless revision's header rules", async () => {
    const t = reader();
    const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
    const body = (method: string, params: Record<string, unknown> = {}, m: unknown = meta): string =>
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: m } });
    const V = { "Mcp-Protocol-Version": "2026-07-28" };
    const cases: [string, string, Record<string, string>, number, number][] = [
      ["no version header", body("tools/list"), { "Mcp-Method": "tools/list" }, 400, -32020],
      ["another version in the header", body("tools/list"), { "Mcp-Protocol-Version": "2025-11-25", "Mcp-Method": "tools/list" }, 400, -32020],
      ["no method header", body("tools/list"), V, 400, -32020],
      ["another method in the header", body("tools/list"), { ...V, "Mcp-Method": "tools/call" }, 400, -32020],
      [
        "another tool in the header",
        body("tools/call", { name: "get_thing" }),
        { ...V, "Mcp-Method": "tools/call", "Mcp-Name": "delete_thing" },
        400,
        -32020,
      ],
      [
        "a version not served",
        body("tools/list", {}, { ...meta, "io.modelcontextprotocol/protocolVersion": "2030-01-01" }),
        { "Mcp-Protocol-Version": "2030-01-01", "Mcp-Method": "tools/list" },
        400,
        -32022,
      ],
      [
        "no client capabilities",
        body("tools/list", {}, { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }),
        { ...V, "Mcp-Method": "tools/list" },
        400,
        -32602,
      ],
      ["an unknown method", body("resources/list"), { ...V, "Mcp-Method": "resources/list" }, 404, -32601],
      ["ping, which the revision removed", body("ping"), { ...V, "Mcp-Method": "ping" }, 404, -32601],
    ];
    for (const [name, b, h, status, code] of cases) {
      const a = await send(rig, "POST", "/mcp", t, b, h);
      assert.deepEqual([a.status, rpcError(a).code], [status, code], `${name}: ${a.body}`);
    }
    const unsupported = await send(
      rig,
      "POST",
      "/mcp",
      t,
      body("tools/list", {}, { ...meta, "io.modelcontextprotocol/protocolVersion": "2030-01-01" }),
      { "Mcp-Protocol-Version": "2030-01-01", "Mcp-Method": "tools/list" },
    );
    assert.ok(
      unsupported.body.includes('"data":{"supported":["2026-07-28","2025-11-25","2025-06-18","2025-03-26"],"requested":"2030-01-01"}'),
      unsupported.body,
    );
    assert.equal((await send(rig, "POST", "/mcp", t, '{"jsonrpc":"2.0","id":1,"result":{}}', V)).status, 400);
  });

  it("malformed messages", async () => {
    const t = all();
    const cases: [string, string, number, number][] = [
      ["not JSON", '{"jsonrpc":', 400, -32700],
      ["a byte order mark", '\uFEFF{"jsonrpc":"2.0","id":1,"method":"ping"}', 400, -32700],
      ["a repeated member", '{"jsonrpc":"2.0","id":1,"id":2,"method":"ping"}', 400, -32700],
      ["a batch", '[{"jsonrpc":"2.0","id":1,"method":"ping"}]', 400, -32600],
      ["not version 2.0", '{"jsonrpc":"1.0","id":1,"method":"ping"}', 400, -32600],
      ["an object as id", '{"jsonrpc":"2.0","id":{},"method":"ping"}', 400, -32600],
      ["a null id", '{"jsonrpc":"2.0","id":null,"method":"ping"}', 400, -32600],
      ["neither a method nor a result", '{"jsonrpc":"2.0","id":1}', 400, -32600],
      ["a string", '"ping"', 400, -32600],
      ["an unknown tool", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"drop_everything"}}', 200, -32602],
      ["a call without a name", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{}}', 200, -32602],
      ["a call without params", '{"jsonrpc":"2.0","id":1,"method":"tools/call"}', 200, -32602],
      ["arguments that are not an object", '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_thing","arguments":[1]}}', 200, -32602],
      ["params that are not an object", '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":[1]}', 200, -32602],
    ];
    for (const [name, b, status, code] of cases) {
      const a = await send(rig, "POST", "/mcp", t, b);
      assert.deepEqual([a.status, rpcError(a).code], [status, code], `${name}: ${a.body}`);
    }
    const unknown = await send(rig, "POST", "/mcp", t, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"drop_everything"}}');
    assert.match(unknown.body, /Unknown tool: drop_everything/);
    for (const method of ["GET", "DELETE"]) {
      const a = await send(rig, method, "/mcp", t);
      assert.equal(a.status, 405, method);
      assert.equal(a.headers.get("Allow"), "POST");
    }
  });

  it("a body over the server's limit is 413", async () => {
    const r2 = await mustStart();
    try {
      const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(6 * 1024 * 1024) } });
      const a = await send(r2, "POST", "/mcp", all(), big);
      assert.equal(a.status, 413);
    } finally {
      await r2.stop();
    }
  });
});

describe("tracing, logs and metrics", () => {
  it("a call is one INTERNAL span beneath its request's, and counted", async () => {
    const rig = await mustStart();
    try {
      await call(rig, reader(), "get_thing", { thingId: "th_1" });
      await call(rig, reader(), "get_thing", { thingId: "missing" });
      const server = rig.spans.find((s) => s.kind === "SERVER" && s.attrs["fw.mcp.method"] === "tools/call");
      assert.ok(server, JSON.stringify(rig.spans.map((s) => [s.kind, s.name, s.attrs])));
      assert.equal(server.attrs["fw.mcp.tool"], "get_thing");
      const inner = rig.spans.find((s) => s.name === "call GET /api/things/{thingId}");
      assert.ok(inner);
      assert.equal(inner.kind, "INTERNAL");
      assert.equal(inner.parent, server);
      assert.equal(inner.attrs["http.route"], "/api/things/{thingId}");
      assert.equal(inner.attrs["http.response.status_code"], 200);
      assert.ok(inner.ended);
      const text = JSON.stringify(rig.boot.metrics.snapshot());
      const line = (name: string, labels: Record<string, string>): number => {
        const fam = rig.boot.metrics.snapshot().families.find((f) => f.name === name);
        const s = fam?.series.find((x) => Object.entries(labels).every(([k, v]) => x.labels[k] === v));
        return s === undefined ? 0 : s.kind === "histogram" ? s.count : s.value;
      };
      assert.equal(line("fw_mcp_tool_calls_total", { tool: "get_thing", outcome: "ok" }), 1, text);
      assert.equal(line("fw_mcp_tool_calls_total", { tool: "get_thing", outcome: "error" }), 1);
      assert.equal(line("fw_mcp_requests_total", { method: "tools/call", outcome: "ok" }), 2);
      assert.equal(line("fw_mcp_tool_call_duration_seconds", { tool: "get_thing" }), 2);
      const lines = rig.logs.records.filter((r) => r.msg === "tool call");
      assert.equal(lines.length, 2);
      assert.equal(lines[1]?.fields["error_code"], "THING_NOT_FOUND");
      assert.equal(lines[0]?.fields["error_code"], undefined);
    } finally {
      await rig.stop();
    }
  });

  it("a request refused before the protocol is counted as refused", async () => {
    const rig = await mustStart();
    try {
      await old(rig, undefined, "ping");
      await old(rig, noDoor(), "ping");
      const fam = rig.boot.metrics.snapshot().families.find((f) => f.name === "fw_mcp_requests_total");
      const refused = fam?.series.find((s) => s.labels["outcome"] === "refused" && s.labels["method"] === "-");
      assert.equal(refused?.kind === "counter" ? refused.value : 0, 2);
    } finally {
      await rig.stop();
    }
  });
});

describe("start-up", () => {
  it("tool rules are start-up problems, reported together", async () => {
    const { tool } = await import("../src/index.ts");
    const { listOp, getOp, createOp, deleteOp, bigOp, publicOp, operatorsOp } = await import("./rig.ts");
    const r = await startRig({
      odd: true,
      tools: [
        tool(listOp, "List-Things", "x"),
        tool(getOp, "get_thing", " "),
        tool(createOp, "create_thing", "Create."),
        tool(deleteOp, "delete_thing", "Delete.").writing(),
        tool(bigOp, "big_thing", "Big.").writing(),
        tool(publicOp, "public_thing", "Public."),
        tool(operatorsOp, "operators_thing", "Operators."),
      ],
    });
    assert.equal(r.ok, false);
    if (r.ok) return;
    const got = r.problems.join("\n");
    for (const want of [
      "tool 'List-Things': the name must match [a-z][a-z0-9_]{0,63}",
      "tool 'get_thing' needs a description",
      "tool 'create_thing' is over a POST operation and must be marked writing() or destructively()",
      "tool 'delete_thing' is over a DELETE operation and must be marked destructively()",
      "tool 'big_thing' is over a GET operation and cannot be marked as writing",
      "tool 'public_thing': its operation names no permission",
      "tool 'operators_thing': an operators-only operation cannot be a tool",
    ]) {
      assert.ok(got.includes(want), `no ${want} in:\n${got}`);
    }
    const dup = await startRig({
      tools: [tool(listOp, "things", "List."), tool(getOp, "things", "Read."), tool(listOp, "things_again", "List again.")],
    });
    assert.equal(dup.ok, false);
    const text = dup.ok ? "" : dup.problems.join("\n");
    assert.ok(text.includes("two tools are named 'things'"), text);
    assert.ok(text.includes("tool 'things_again' and tool 'things' are over one operation, listThings"), text);
    const many = await startRig({
      tools: Array.from({ length: 129 }, (_, i) => tool(listOp, `t${i}`, "List.")),
    });
    assert.equal(many.ok, false);
    assert.ok(many.ok ? false : many.problems.join("\n").includes("129 tools are declared; at most 128"));
  });

  it("a tool over an operation that is not bound or not declared", async () => {
    const { tool } = await import("../src/index.ts");
    const { publicOp, operatorsOp } = await import("./rig.ts");
    const { operation, Rec, Str } = await import("@seroni/openapi");
    const stray = operation({
      id: "strayThing",
      method: "GET",
      path: "/api/stray",
      response: Rec("Stray", { a: Str() }),
      auth: { context: true, permission: (await import("@seroni/core")).permission("things:thing:read") },
    });
    void publicOp;
    void operatorsOp;
    const r = await startRig({ tools: [tool(stray, "stray_thing", "A stray.")] });
    assert.equal(r.ok, false);
    assert.ok(r.ok ? false : r.problems.join("\n").includes("tool 'stray_thing': its operation GET /api/stray is not bound"));
  });

  it("the endpoint needs a limit, a resolver and its addresses; all are reported at once", async () => {
    const r = await startRig({ noLimit: true, noResolver: true, env: { MCP_PUBLIC_URL: "", MCP_AUTHORIZATION_SERVER: "http://platform.example.com", APP_ENV: "production" } });
    assert.equal(r.ok, false);
    const got = r.ok ? "" : r.problems.join("\n");
    for (const want of [
      "the MCP endpoint needs a rate limit (limit)",
      "the MCP endpoint needs a resolver that checks the audience of a token (resolver)",
      "key 'mcp.public-url': is required when mcp.enabled is true",
      "key 'mcp.authorization-server': must be https",
    ]) {
      assert.ok(got.includes(want), `no ${want} in:\n${got}`);
    }
  });

  it("the public URL and the authorization server default from the auth module's settings", async () => {
    const rig = await mustStart({
      withAuth: true,
      env: {
        MCP_PUBLIC_URL: "",
        MCP_AUTHORIZATION_SERVER: "",
        AUTH_ISSUER: ISSUER,
        AUTH_CLIENT_ID: "things-web",
        AUTH_PUBLIC_BASE_URL: "https://things.example.com/",
      },
    });
    try {
      assert.deepEqual(rig.declared.protectedResource(rig.boot), {
        ok: true,
        value: { uri: "https://things.example.com/mcp", name: "things tools" },
      });
      const md = await send(rig, "GET", "/.well-known/oauth-protected-resource/mcp", undefined);
      assert.match(md.body, /"authorization_servers":\["https:\/\/platform\.example\.com"\]/);
    } finally {
      await rig.stop();
    }
  });

  it("a public URL that is not acceptable as a resource, and http outside local and test", async () => {
    const q = await startRig({ env: { MCP_PUBLIC_URL: "https://things.example.com/mcp?x=1" } });
    assert.equal(q.ok, false);
    assert.ok(q.ok ? false : q.problems.join("\n").includes("key 'mcp.public-url': must carry no user, query or fragment"));
    const bad = await startRig({ env: { MCP_PUBLIC_URL: "https://things.example.com/caf\u00e9" } });
    assert.equal(bad.ok, false);
    assert.ok(bad.ok ? false : bad.problems.join("\n").includes("is not acceptable as a resource the platform can issue tokens for"));
    const plain = await startRig({ env: { APP_ENV: "production", MCP_PUBLIC_URL: "http://things.example.com/mcp", MCP_AUTHORIZATION_SERVER: ISSUER } });
    assert.equal(plain.ok, false);
    assert.ok(plain.ok ? false : plain.problems.join("\n").includes("must be https (http is allowed only when APP_ENV is local or test)"));
    const origin = await startRig({ env: { MCP_ALLOWED_ORIGINS: "https://a.example.com/path" } });
    assert.equal(origin.ok, false);
    assert.ok(origin.ok ? false : origin.problems.join("\n").includes("is not an origin"));
    const range = await startRig({ env: { MCP_MAX_RESULT_BYTES: "10" } });
    assert.equal(range.ok, false);
    const path = await startRig({ env: { MCP_PATH: "/mcp/" } });
    assert.equal(path.ok, false);
  });

  it("the endpoint is off unless enabled, and its tools are checked all the same", async () => {
    const rig = await mustStart({ noLimit: true, noResolver: true, env: { MCP_ENABLED: "false", MCP_PUBLIC_URL: "" } });
    try {
      assert.equal(rig.routes.length, 0);
      for (const path of ["/mcp", "/.well-known/oauth-protected-resource"]) {
        assert.equal((await send(rig, "POST", path, all(), '{"jsonrpc":"2.0","id":1,"method":"ping"}')).status, 404, path);
      }
      assert.deepEqual(rig.declared.protectedResource(rig.boot), { ok: true, value: undefined });
    } finally {
      await rig.stop();
    }
    const { tool } = await import("../src/index.ts");
    const { createOp } = await import("./rig.ts");
    const r = await startRig({ env: { MCP_ENABLED: "false" }, tools: [tool(createOp, "create_thing", "Create.")] });
    assert.equal(r.ok, false);
    assert.ok(r.ok ? false : r.problems.join("\n").includes("must be marked writing() or destructively()"));
  });

  it("the protected resource, as the flowcatalyst module syncs it", async () => {
    const rig = await mustStart({ env: { MCP_PUBLIC_URL: "HTTPS://Things.Example.com:443/mcp" } });
    try {
      assert.deepEqual(rig.declared.protectedResource(rig.boot), {
        ok: true,
        value: { uri: "https://things.example.com/mcp", name: "things tools" },
      });
    } finally {
      await rig.stop();
    }
  });
});

void problem;
void serviceError;
void jwt;
