import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { PlatformClient, PlatformConfigClient, checkClientManagedRoleConflicts } from "@seroni/logres";
import { ServiceClient, noCircuitBreaker, noRetry } from "@seroni/httpclient";
import { readConformanceJson } from "@seroni/testing";
import { declareAdmin } from "../src/index.ts";
import { partitionsAdmin } from "../src/partitions.ts";
import { activityAdmin, adminDefinitions, eventTypesAdmin, rolesAdmin, usersAdmin } from "../src/platform/index.ts";
import { platformConfigAdmin } from "../src/platform-config.ts";
import { boot, code, logging, must, serve, type LogLine, type Server } from "./helpers.ts";

interface Fixed {
  readonly status?: number;
  readonly body?: unknown;
  /** The body as it is, for what `JSON.stringify` cannot write. */
  readonly text?: string;
}
interface Call {
  readonly call: string;
  readonly search: URLSearchParams;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

const orders = code("orders");
let server: http.Server;
let base = "";
let calls: Call[] = [];
let answers: (call: string) => Fixed | undefined = () => undefined;

before(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const u = new URL(req.url ?? "/", "http://platform");
      const call = `${req.method ?? "GET"} ${decodeURIComponent(u.pathname)}`;
      calls.push({ call, search: u.searchParams, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      const a = answers(call) ?? { status: 404, body: { error: "NOT_FOUND" } };
      res.writeHead(a.status ?? 200, { "Content-Type": "application/json" });
      res.end(a.text ?? (a.body === undefined ? "" : JSON.stringify(a.body)));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});
beforeEach(() => {
  calls = [];
});

function platform(enabled = true, application = "orders"): PlatformClient {
  return new PlatformClient({
    application,
    enabled,
    httpClient: new ServiceClient({
      name: "platform",
      baseUrl: base,
      auth: { kind: "bearer", token: () => "svc-token-DO-NOT-SHOW" },
      retry: noRetry(),
      circuitBreaker: noCircuitBreaker(),
    }),
  });
}

async function start(client = platform()): Promise<{ readonly server: Server; readonly lines: LogLine[] }> {
  const { logger, lines } = logging();
  const parts = [eventTypesAdmin(orders), rolesAdmin(orders), usersAdmin(orders), activityAdmin(orders)];
  const admin = declareAdmin({ application: orders, sections: parts.map((p) => p.section) });
  const { boot: b } = await boot(() => undefined, { logger });
  return { server: await serve(admin, b, parts.flatMap((p) => must(p.bind(client, logger)))), lines };
}

interface Case {
  readonly name: string;
  readonly method?: string;
  readonly path: string;
  readonly permissions: readonly string[];
  readonly body?: unknown;
  readonly override?: unknown;
  readonly expect: Readonly<Record<string, unknown>> & { readonly status: number };
}

/** The text of an answer never names the platform's host, the token or the platform's own words. */
function assertSilent(text: string): void {
  for (const secret of ["DO-NOT-SHOW", base, "127.0.0.1", "boom"]) assert.ok(!text.includes(secret), text);
}

describe("conformance/admin/platform-reads.json", () => {
  const v = readConformanceJson<{ platform: Record<string, unknown>; cases: Case[] }>("admin/platform-reads.json");
  for (const c of v.cases) {
    it(c.name, async () => {
      const over = c.override as { path: string; status: number; body: unknown } | undefined;
      answers = (call) => {
        const path = call.slice(4);
        if (over?.path === path) return { status: over.status, body: over.body };
        return path in v.platform ? { body: v.platform[path] } : undefined;
      };
      const { server: s } = await start();
      const a = await s.send({ permissions: c.permissions }, "GET", c.path);
      const e = c.expect;
      assert.equal(a.status, e.status, a.text);
      assert.equal(calls.length > 0, e["platformCalled"]);
      assert.equal(a.code, e.status === 200 ? a.code : e["error"]);
      if (e["message"] !== undefined) assert.equal(a.message, e["message"]);
      assertSilent(a.text);
      if (e["items"] !== undefined) {
        const items = a.json["items"] as Record<string, string>[];
        assert.deepEqual(items.map((i) => i["code"] ?? i["name"]), e["items"]);
        assert.equal(a.json["nextCursor"] ?? null, e["nextCursor"]);
      }
      if (e["code"] !== undefined) {
        assert.equal((a.json["eventType"] as { code: string }).code, e["code"]);
        assert.deepEqual((a.json["versions"] as { version: string }[]).map((x) => x.version), e["versions"]);
      }
      if (e["name"] !== undefined) {
        assert.equal((a.json["role"] as { name: string }).name, e["name"]);
        assert.deepEqual(a.json["permissions"], e["permissions"]);
      }
    });
  }
});

for (const file of ["users", "activity"] as const) {
  describe(`conformance/admin/${file}.json`, () => {
    const v = readConformanceJson<{ platform: Record<string, Fixed>; cases: Case[] }>(`admin/${file}.json`);
    for (const c of v.cases) {
      it(c.name, async () => {
        const over = (c.override ?? {}) as Record<string, Fixed>;
        answers = (call) => over[call] ?? v.platform[call];
        const { server: s, lines } = await start();
        const a = await s.send({ permissions: c.permissions }, c.method ?? "GET", c.path, c.body);
        const e = c.expect;
        const seen: string[] = [];
        const check = (key: string, got: unknown): void => {
          if (!(key in e)) return;
          seen.push(key);
          assert.deepEqual(got, e[key], `${key}: ${a.text}`);
        };
        check("status", a.status);
        check("calls", calls.map((x) => x.call));
        check("error", a.code);
        check("message", a.message);
        assertSilent(a.text);
        assert.ok(!JSON.stringify(lines).includes("DO-NOT-SHOW"));
        const hasLink = typeof a.json["inviteLink"] === "string" || a.text.includes("inviteLink");
        check("answerHasLink", hasLink);
        if (hasLink) assert.equal(a.headers.get("Cache-Control"), "no-store");
        if ("items" in e) {
          check("items", (a.json["items"] as Record<string, string>[]).map((i) => i["id"] ?? i["userId"]));
          check("nextCursor", a.json["nextCursor"] ?? null);
        }
        if ("platformBody" in e) check("platformBody", JSON.parse(calls[0]?.body ?? "null"));
        const inner = (a.json["event"] ?? a.json["job"] ?? a.json) as Record<string, unknown>;
        check("id", inner["id"]);
        check("targetUrl", inner["targetUrl"]);
        for (const key of ["roles", "invitationSent", "expiresAt", "dataTruncated"]) check(key, a.json[key]);
        check("dispatchJobs", (a.json["dispatchJobs"] as { id: string }[] | undefined)?.map((j) => j.id));
        const attempts = a.json["attempts"] as { responseBody?: string; responseBodyTruncated: boolean }[] | undefined;
        check("attemptBodyLengths", attempts?.map((x) => x.responseBody?.length ?? 0));
        check("attemptBodyTruncated", attempts?.map((x) => x.responseBodyTruncated));
        assert.deepEqual([...seen].sort(), Object.keys(e).sort(), "an expectation of the vector was not compared");
        if (file === "activity" && calls[0] !== undefined && !/\/(events|dispatch-jobs)\/./.test(calls[0].call)) {
          assert.equal(calls[0].search.get("applications"), "orders");
        }
      });
    }
  });
}

describe("conformance/admin/payload-text.json", () => {
  interface TextCase {
    readonly name: string;
    readonly json: string;
    readonly status: number;
    readonly text: string | null;
  }
  const v = readConformanceJson<{ cases: TextCase[] }>("admin/payload-text.json");
  assert.ok(v.cases.length > 0);
  for (const c of v.cases) {
    it(c.name, async () => {
      answers = (call) => {
        if (call === "GET /api/events/ev_1") {
          return { text: `{"id":"ev_1","type":"orders:a:b:c","source":"s","time":"t","data":${c.json}}` };
        }
        if (call === "GET /api/event-types/et_1") {
          return {
            text: `{"id":"et_1","code":"orders:a:b:c","application":"orders","specVersions":[{"version":"0.9","status":"OLD"},{"version":"1.0","status":"CURRENT","schema":${c.json}}]}`,
          };
        }
        return { body: [] };
      };
      const { server: s } = await start();
      const all = { permissions: ["orders:admin:*:*"] };
      const event = await s.send(all, "GET", "/api/admin/events/ev_1");
      const eventType = await s.send(all, "GET", "/api/admin/event-types/et_1");
      assert.deepEqual([event.status, eventType.status], [c.status, c.status], event.text);
      if (c.status !== 200) {
        assert.deepEqual([event.code, eventType.code], ["PLATFORM_ERROR", "PLATFORM_ERROR"]);
        return;
      }
      assert.equal(event.json["data"] ?? null, c.text);
      const versions = eventType.json["versions"] as { schema?: string }[];
      assert.equal(versions[0]?.schema, undefined);
      assert.equal(versions[1]?.schema ?? null, c.text);
    });
  }
});

describe("the sections behind the platform", () => {
  const view = { permissions: ["orders:admin:*:*"] };
  const invitation = { email: "a@b.c", name: "A", clientId: "acme", roles: ["orders:clerk"] };
  const operations: readonly (readonly [method: string, path: string, permission: string, body?: unknown])[] = [
    ["GET", "/api/admin/users", "users:view"],
    ["GET", "/api/admin/users/prn_1", "users:view"],
    ["POST", "/api/admin/users", "users:invite", invitation],
    ["GET", "/api/admin/invitations", "users:view"],
    ["POST", "/api/admin/invitations/prn_1/resend", "users:resend", {}],
    ["DELETE", "/api/admin/invitations/prn_1", "users:revoke"],
    ["GET", "/api/admin/events", "activity:view"],
    ["GET", "/api/admin/events/ev_1", "activity:view"],
    ["GET", "/api/admin/dispatch-jobs", "activity:view"],
    ["GET", "/api/admin/dispatch-jobs/dj_1", "activity:view"],
  ];

  it("decide the caller's permission before the body is read and before the platform is called", async () => {
    answers = () => ({ status: 500, body: { error: "boom" } });
    const { server: s } = await start();
    const every = [...new Set(operations.map((o) => o[2]))].map((p) => `orders:admin:${p}`);
    for (const [method, path, permission, body] of operations) {
      const needed = `orders:admin:${permission}`;
      const others = { permissions: ["orders:admin:console:view", "billing:admin:*:*", ...every.filter((p) => p !== needed)] };
      for (const sent of body === undefined ? [undefined] : [body, { nonsense: true }]) {
        const a = await s.send(others, method, path, sent);
        assert.deepEqual([a.status, a.code, a.message], [403, "FORBIDDEN", `this needs the permission ${needed}`], path);
      }
      assert.equal((await s.send(undefined, method, path, body)).status, 401, path);
    }
    assert.deepEqual(calls, []);
    for (const [method, path, permission, body] of operations) {
      calls = [];
      const a = await s.send({ permissions: [`orders:admin:${permission}`] }, method, path, body);
      assert.deepEqual([a.status, a.code, calls.length], [502, "PLATFORM_ERROR", 1], `${method} ${path}: ${a.text}`);
    }
  });

  it("check an invitation before anything is sent", async () => {
    const { server: s } = await start();
    for (const wrong of [
      { email: "nope" }, { name: " " }, { clientId: "" }, { roles: [" "] }, { roles: Array(51).fill("clerk") }, { extra: 1 },
    ]) {
      const a = await s.send(view, "POST", "/api/admin/users", { ...invitation, ...wrong });
      assert.deepEqual([a.status, calls.length], [400, 0], `${JSON.stringify(wrong)}: ${a.text}`);
    }
  });

  it("send the filters and the page to the platform", async () => {
    answers = (call) => ({ body: call.endsWith("/users") ? { users: [], total: 0 } : [] });
    const { server: s } = await start();
    const asked = async (path: string): Promise<Record<string, string>> => {
      assert.equal((await s.send(view, "GET", path)).status, 200);
      return Object.fromEntries(calls.at(-1)?.search ?? []);
    };
    assert.deepEqual(
      await asked("/api/admin/events?type=orders:a:b:c&subject=s&correlationId=c&clientId=clt_1&limit=10&after=20&until=%20"),
      { applications: "orders", type: "orders:a:b:c", subject: "s", correlationId: "c", clientId: "clt_1", limit: "11", offset: "20" },
    );
    assert.deepEqual(await asked("/api/admin/dispatch-jobs?status=FAILED&code=orders:a:b:c&messageGroup=g&limit=5"), {
      applications: "orders", statuses: "FAILED", code: "orders:a:b:c", messageGroup: "g", limit: "6", offset: "0",
    });
    assert.deepEqual(await asked("/api/admin/users?q=ann&active=false&clientId=acme&roles=orders:clerk,billing:x,short&after=2"), {
      q: "ann", active: "false", clientId: "acme", roles: "orders:clerk,short", page: "2", pageSize: "50",
    });
  });

  it("end on a page that is exactly full", async () => {
    answers = (call) => ({ body: { [call.endsWith("/users") ? "users" : "invitations"]: [], total: 4 } });
    const { server: s } = await start();
    for (const list of ["users", "invitations"]) {
      assert.equal((await s.send(view, "GET", `/api/admin/${list}?limit=2`)).json["nextCursor"], "1");
      assert.equal((await s.send(view, "GET", `/api/admin/${list}?limit=2&after=1`)).json["nextCursor"], undefined);
    }
  });

  it("refuse a bad cursor, time or status before the platform is asked", async () => {
    const { server: s } = await start();
    for (const [path, code] of [
      ["events?after=-1", "INVALID_CURSOR"], ["events?until=2026-13-01", "INVALID_TIMESTAMP"],
      ["dispatch-jobs?since=nope", "INVALID_TIMESTAMP"], ["dispatch-jobs?status=completed", "INVALID_STATUS"],
      ["dispatch-jobs?after=1.5", "INVALID_CURSOR"],
    ] as const) {
      const a = await s.send(view, "GET", `/api/admin/${path}`);
      assert.deepEqual([a.status, a.code], [400, code], path);
    }
    assert.deepEqual(calls, []);
  });

  it("read an answer without a body as a failure, except for a revoke", async () => {
    answers = () => ({ status: 200 });
    const { server: s } = await start();
    assert.equal((await s.send(view, "GET", "/api/admin/events")).code, "PLATFORM_ERROR");
    assert.equal((await s.send(view, "DELETE", "/api/admin/invitations/prn_1")).status, 204);
  });

  it("show a target without its credentials, and no job whose code only starts like the application", async () => {
    const job = (id: string, code: string, targetUrl: string) => ({ id, code, targetUrl, status: "FAILED" });
    answers = () => ({
      body: [
        job("a", "orders", "https://u:p@host.example:8443/hooks/x@y?token=S#f"),
        job("b", "orders-x:y", "https://h/"),
        job("c", "orders:a:b:c", "https://h/x@y"),
      ],
    });
    const { server: s } = await start();
    const a = await s.send(view, "GET", "/api/admin/dispatch-jobs");
    assert.deepEqual(
      (a.json["items"] as { id: string; targetUrl: string }[]).map((j) => [j.id, j.targetUrl]),
      [["a", "https://host.example:8443/hooks/x@y"], ["c", "https://h/x@y"]],
    );
  });

  it("answer 503 without a platform connection and are refused for another application", async () => {
    const { server: s } = await start(platform(false));
    const a = await s.send(view, "GET", "/api/admin/users");
    assert.equal(a.status, 503);
    assert.equal(a.code, "PLATFORM_NOT_CONFIGURED");
    const other = usersAdmin(orders).bind(platform(true, "billing"), logging().logger);
    assert.equal(other.ok, false);
    assert.match(other.ok ? "" : (other.error.problems[0]?.message ?? ""), /'orders' but flowcatalyst\.application is 'billing'/);
  });

  it("treat a field of the wrong type as a failed read, and log the cause without the caller's data", async () => {
    answers = () => ({ body: { users: [{ id: 7, email: "ann@example.com" }], total: 1 } });
    const { server: s, lines } = await start();
    const a = await s.send(view, "GET", "/api/admin/users");
    assert.equal(a.status, 502);
    assert.equal(a.code, "PLATFORM_ERROR");
    const warned = lines.filter((l) => l.level === "warn");
    assert.equal(warned.length, 1);
    assert.ok(!JSON.stringify(warned).includes("ann@example.com"));
  });

  it("cut a payload before a surrogate pair and accept a time without seconds", async () => {
    const text = `${"x".repeat(19_999)}\u{1F600}tail`;
    answers = (call) =>
      call === "GET /api/events/ev_1"
        ? { body: { id: "ev_1", type: "orders:a:b:c", source: "s", time: "t", data: text, contextData: null } }
        : { body: [] };
    const { server: s } = await start();
    const a = await s.send(view, "GET", "/api/admin/events/ev_1");
    assert.equal((a.json["data"] as string).length, 19_999);
    assert.equal(a.json["dataTruncated"], true);
    const listed = await s.send(view, "GET", "/api/admin/events?since=2026-10-16T08:00Z&limit=500");
    assert.equal(listed.status, 200, listed.text);
    assert.equal(calls.at(-1)?.search.get("since"), "2026-10-16T08:00Z");
    assert.equal(calls.at(-1)?.search.get("limit"), "201");
  });
});

describe("the admin definitions", () => {
  const admin = declareAdmin({ application: orders, sections: [eventTypesAdmin(orders).section, rolesAdmin(orders).section] });
  const codes = ["orders:admin:console:view", "orders:admin:event-types:view", "orders:admin:roles:view"];

  it("hold every permission and one role that grants them one by one", () => {
    const d = adminDefinitions(admin);
    assert.deepEqual(d.permissions, [
      { code: codes[0], description: "Open the admin area" },
      { code: codes[1], description: "View event types in the admin area" },
      { code: codes[2], description: "View roles in the admin area" },
    ]);
    assert.deepEqual(d.roles.map((r) => [r.name, r.displayName, r.permissions]), [["admin", "Administrator", codes]]);
    assert.deepEqual([d.problems, d.warnings], [[], []]);
  });

  it("let the platform module refuse a client-managed role that opens an operators-only section", () => {
    const area = declareAdmin({ application: orders, sections: [partitionsAdmin(orders).section] });
    const conflicts = (permissions: string[]): readonly string[] =>
      checkClientManagedRoleConflicts("orders", [{ name: "client-admin", clientManaged: true, permissions }], {
        operatorsOnlyPermissions: area.operatorsOnlyPermissions(),
      });
    assert.equal(conflicts(["orders:admin:*:*"]).length, 2);
    assert.deepEqual(conflicts(["orders:admin:console:view"]), []);
  });

  it("leave an application's own role and permissions alone", () => {
    const own = { name: "admin", permissions: [codes[0] as string] };
    assert.deepEqual(adminDefinitions(admin, { declared: { roles: [own] } }).roles, []);
    const declared = { permissions: [{ code: codes[0] as string }] };
    assert.deepEqual(adminDefinitions(admin, { declared }).permissions.map((p) => p.code), codes.slice(1));
    assert.equal(adminDefinitions(admin, { roleName: "platform-operator" }).roles[0]?.displayName, "Platform operator");
  });

  it("warn when no role can open the area, and refuse a name for a role that is not added", () => {
    const d = adminDefinitions(admin, { withoutRole: true, roleName: "x" });
    assert.equal(d.problems.length, 1);
    assert.equal(d.warnings.length, 1);
    assert.deepEqual([d.roles.length, d.permissions.length], [0, 3]);
    const mapped = adminDefinitions(admin, {
      withoutRole: true,
      declared: { roles: [{ name: "boss", permissions: [] }] },
      permissionMapper: (roles) => (roles[0] === "orders:boss" ? ["orders:admin:*:*"] : []),
    });
    assert.deepEqual(mapped.warnings, []);
  });
});

describe("the platform-config section", () => {
  const all = {
    permissions: ["view", "manage", "reveal", "all-clients"].map((a) => `orders:admin:platform-config:${a}`),
    client: "_platform",
    principal: "usr_op",
  };
  const rows = [
    { section: "mail", property: "host", valueType: "PLAIN", value: "smtp.test", updatedAt: "2026-10-01T00:00:00Z" },
    { section: "mail", property: "password", valueType: "SECRET", value: "leaked-DO-NOT-SHOW", updatedAt: "2026-10-01T00:00:00Z" },
    { section: "mail", property: "from", clientId: "clt_1", clientIdentifier: "acme", valueType: "PLAIN", value: "a", updatedAt: "2026-10-01T00:00:00Z" },
    { section: "mail", property: "from", clientId: "clt_2", clientIdentifier: "globex", valueType: "PLAIN", value: "g", updatedAt: "2026-10-01T00:00:00Z" },
  ];

  async function startConfig(): Promise<{ readonly server: Server; readonly lines: LogLine[] }> {
    answers = (call) => {
      if (call === "GET /api/platform-config/orders" || call === "GET /api/config/orders") return { body: { items: rows } };
      if (call.endsWith("/secret")) return { body: { section: "mail", property: "password", value: "plain-DO-NOT-LOG", updatedAt: "2026-10-01T00:00:00Z" } };
      if (call.startsWith("PUT")) return { body: { section: "mail", property: "password", valueType: "SECRET", value: "***", updatedAt: "2026-10-02T00:00:00Z" } };
      if (call.startsWith("DELETE")) return { status: 204 };
      return undefined;
    };
    const { logger, lines } = logging();
    const part = platformConfigAdmin(orders);
    const { boot: b } = await boot(() => undefined, { logger });
    const bound = must(part.bind(new PlatformConfigClient({ platform: platform() }), logger));
    return { server: await serve(declareAdmin({ application: orders, sections: [part.section] }), b, bound), lines };
  }

  it("masks secrets, and shows a client's user the global values and their own", async () => {
    const { server: s } = await startConfig();
    const a = await s.send(all, "GET", "/api/admin/platform-config");
    assert.equal(a.status, 200, a.text);
    assert.equal((a.json["items"] as unknown[]).length, 4);
    assert.ok(!a.text.includes("DO-NOT-SHOW") && !a.text.includes("clientIdentifier"));
    const own = { permissions: ["orders:admin:platform-config:view"], client: "acme" };
    const mine = await s.send(own, "GET", "/api/admin/platform-config");
    assert.deepEqual((mine.json["items"] as { clientId?: string }[]).map((i) => i.clientId), [undefined, undefined, "clt_1"]);
    const theirs = await s.send(own, "GET", "/api/admin/platform-config?clientId=globex");
    assert.equal(theirs.code, "CLIENT_FORBIDDEN");
  });

  it("sets on behalf of the caller, deletes, and reveals without caching or logging the value", async () => {
    const { server: s, lines } = await startConfig();
    const set = await s.send(all, "PUT", "/api/admin/platform-config/mail/password", { value: "new-DO-NOT-LOG", valueType: "SECRET" });
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json["value"], "***");
    assert.equal(calls.at(-1)?.headers["x-on-behalf-of"], "usr_op");
    assert.equal((await s.send(all, "DELETE", "/api/admin/platform-config/mail/password")).status, 204);
    const shown = await s.send(all, "POST", "/api/admin/platform-config/mail/password/reveal");
    assert.equal(shown.status, 200, shown.text);
    assert.equal(shown.json["value"], "plain-DO-NOT-LOG");
    assert.equal(shown.headers.get("Cache-Control"), "no-store");
    assert.equal(lines.filter((l) => l.level === "info").length, 3);
    assert.ok(!JSON.stringify(lines).includes("DO-NOT-LOG"));
  });

  it("refuses a reveal to who may only manage, and a bad name before any call", async () => {
    const { server: s } = await startConfig();
    const manage = { permissions: ["orders:admin:platform-config:manage"] };
    assert.equal((await s.send(manage, "POST", "/api/admin/platform-config/mail/password/reveal")).status, 403);
    const bad = await s.send(all, "PUT", "/api/admin/platform-config/Mail/password", { value: "x", valueType: "PLAIN" });
    assert.equal(bad.code, "INVALID_NAME");
    assert.equal(calls.length, 0);
  });
});
