import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import {
  App,
  err,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  ok,
  permission,
  serviceError,
  type ActiveSpan,
  type Boot,
  type MemoryLogger,
  type SpanAttributes,
  type SpanKindName,
  withActiveSpan,
} from "@seroni/core";
import { AuthModule, BearerContextResolver, JwksCache, JwtVerifier, encodeBase64Url, type Jwk } from "@seroni/auth";
import { compileApp, type CompiledHttpApp, type HttpMiddleware, type Route } from "@seroni/http";
import {
  Arr,
  Dflt,
  Enum,
  Int32,
  Opt,
  Rec,
  Str,
  Text,
  bind,
  operation,
  serveOperations,
  type BoundOperation,
  type OperationData,
} from "@seroni/openapi";
import { createServerAdapter } from "@seroni/runtime";
import { KeyResolvers, MemoryRateLimiter, policyFromMs, rateLimitMiddleware } from "@seroni/ratelimit";
import { FakeClock } from "@seroni/testing";
import { mcpModule, tool, type McpDeclared, type Tool } from "../src/index.ts";

export const ISSUER = "https://platform.example.com";
export const RESOURCE = "https://things.example.com/mcp";

const readThings = permission("things:thing:read");
const manageThings = permission("things:thing:manage");
export const DOOR = "things:admin:mcp:call";

const Tag = Rec("Tag", { label: Str() });
const Thing = Rec("Thing", { id: Str(), name: Str(), tags: Arr(Tag) });
const ThingPage = Rec("ThingPage", { items: Arr(Thing) });
const CreateBody = Rec("CreateBody", { name: Text({ notBlank: true, maxLength: 50 }), tags: Arr(Tag) });
const Blob = Rec("Blob", { text: Str() });
const ThingStatus = Enum(["OPEN", "CLOSED"]);

const read = { context: true, permission: readThings } as const;
const manage = { context: true, permission: manageThings } as const;

export const listOp = operation({
  id: "listThings",
  method: "GET",
  path: "/api/things",
  summary: "List things",
  query: { status: Opt(ThingStatus), limit: Dflt(Int32(), 50), label: Arr(Str()) },
  response: ThingPage,
  auth: read,
});
export const getOp = operation({
  id: "getThing",
  method: "GET",
  path: "/api/things/{thingId}",
  summary: "Read a thing",
  params: { thingId: Str() },
  response: Thing,
  auth: read,
  errors: [{ status: 404, code: "THING_NOT_FOUND", message: "there is no such thing" }],
});
export const createOp = operation({
  id: "createThing",
  method: "POST",
  path: "/api/things",
  summary: "Create a thing",
  body: CreateBody,
  response: Thing,
  status: 201,
  auth: manage,
});
export const deleteOp = operation({
  id: "deleteThing",
  method: "DELETE",
  path: "/api/things/{thingId}",
  summary: "Delete a thing",
  params: { thingId: Str() },
  auth: manage,
});
export const bigOp = operation({
  id: "bigThing",
  method: "GET",
  path: "/api/big",
  summary: "A large answer",
  response: Blob,
  auth: read,
});
/** An operation with a limit of its own: one call an hour per principal. */
export const limitedOp = operation({
  id: "limitedThings",
  method: "GET",
  path: "/api/limited",
  summary: "A limited answer",
  response: ThingPage,
  auth: read,
  middleware: [
    rateLimitMiddleware({
      limiter: MemoryRateLimiter.create("own", policyFromMs(1, 3_600_000, 1), { clock: new FakeClock() }),
      keyResolver: KeyResolvers.principal(),
    }),
  ],
});
export const publicOp = operation({ id: "publicThing", method: "GET", path: "/api/public", response: Blob });
export const operatorsOp = operation({
  id: "operatorsThing",
  method: "GET",
  path: "/api/operators",
  response: Blob,
  auth: { context: true, permission: readThings, operatorsOnly: true },
});

export function goodTools(): Tool[] {
  return [
    tool(listOp, "list_things", "List the client's things, optionally by status and label."),
    tool(getOp, "get_thing", "Read one thing by its id."),
    tool(createOp, "create_thing", "Create a thing with a name.").writing(),
    tool(deleteOp, "delete_thing", "Delete a thing. This cannot be undone.").destructively().idempotently(),
    tool(bigOp, "big_thing", "Return a large answer."),
  ];
}

// ---- tokens: real RS256 JWTs over a static JWKS ---------------------------------------------------

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const jwks = JwksCache.fromStatic([
  { ...(rsa.publicKey.export({ format: "jwk" }) as Jwk), kid: "k1", alg: "RS256", use: "sig" },
]);
const b64 = (o: unknown): string => encodeBase64Url(new TextEncoder().encode(JSON.stringify(o)));
export const NOW_MS = 1_760_000_000_000;
const nowSec = NOW_MS / 1000;

export function jwt(claims: Record<string, unknown>): string {
  const h = b64({ alg: "RS256", typ: "JWT", kid: "k1" });
  const p = b64(claims);
  const sig = cryptoSign("sha256", Buffer.from(`${h}.${p}`, "ascii"), rsa.privateKey);
  return `${h}.${p}.${encodeBase64Url(new Uint8Array(sig))}`;
}

/** A token issued for the endpoint (aud = the resource) unless `extra` says otherwise. */
export function token(roles: readonly string[], extra: Record<string, unknown> = {}): string {
  return jwt({
    iss: ISSUER,
    aud: RESOURCE,
    sub: "svc_agent1",
    type: "SERVICE",
    clients: ["acme"],
    roles,
    // the permissions an access token carries are its scope; a role is not a permission
    scope: roles.join(" "),
    token_use: "api",
    iat: nowSec - 10,
    exp: nowSec + 3600,
    ...extra,
  });
}

export const reader = (): string => token([DOOR, "things:thing:read"]);
export const all = (): string => token([DOOR, "things:thing:read", "things:thing:manage"]);
export const noDoor = (): string => token(["things:thing:read", "things:thing:manage"]);

// ---- spans ------------------------------------------------------------------------------------------

export interface RecordedSpan {
  readonly kind: SpanKindName;
  readonly name: string;
  readonly attrs: Record<string, unknown>;
  readonly parent: RecordedSpan | undefined;
  failed: boolean;
  ended: boolean;
}

function fakeSpan(into: RecordedSpan[], kind: SpanKindName, name: string, attrs: SpanAttributes | undefined, parent: RecordedSpan | undefined): ActiveSpan {
  const rec: RecordedSpan = { kind, name, attrs: { ...attrs }, parent, failed: false, ended: false };
  into.push(rec);
  const self: ActiveSpan = {
    isRecording: () => true,
    startChild: (k, n, a) => fakeSpan(into, k, n, a, rec),
    startLinkedRoot: (k, n, a) => fakeSpan(into, k, n, a, undefined),
    setAttributes: (a) => void Object.assign(rec.attrs, a),
    recordEvent: () => {},
    rename: () => {},
    markFailed: () => void (rec.failed = true),
    trustCaller: () => {},
    markStream: () => {},
    carrier: () => undefined,
    end: () => void (rec.ended = true),
  };
  return self;
}

// ---- the application --------------------------------------------------------------------------------

export interface Seen {
  principal: string;
  correlation: string;
  query: string;
  auth: string;
  ran: number;
}

export interface RigOptions {
  readonly env?: Record<string, string>;
  readonly tools?: readonly Tool[];
  readonly limit?: HttpMiddleware;
  readonly noLimit?: boolean;
  readonly noResolver?: boolean;
  readonly big?: number;
  readonly odd?: boolean;
  readonly limited?: boolean;
  readonly withAuth?: boolean;
}

export interface Rig {
  readonly base: string;
  readonly seen: Seen;
  readonly logs: MemoryLogger;
  readonly spans: RecordedSpan[];
  readonly boot: Boot;
  readonly declared: McpDeclared;
  readonly routes: readonly Route[];
  readonly app: CompiledHttpApp;
  stop(): Promise<void>;
}

export type RigResult = { ok: true; rig: Rig } | { ok: false; problems: string[] };

export async function startRig(o: RigOptions = {}): Promise<RigResult> {
  const clock = new FakeClock(NOW_MS);
  const logs = memoryLogger(clock);
  const env = {
    APP_ENV: "test",
    MCP_ENABLED: "true",
    MCP_PUBLIC_URL: RESOURCE,
    MCP_AUTHORIZATION_SERVER: ISSUER,
    ...o.env,
  };
  const decl = App.declare({
    name: "things",
    fs: memoryFileSystem({}),
    env: memoryEnvironment(env),
    clock,
    logger: logs,
  });
  const tools = o.tools ?? [...goodTools(), ...(o.limited ? [tool(limitedOp, "limited_things", "A tool with a limit of its own.")] : [])];
  if (o.withAuth) decl.module(AuthModule);
  const declared = decl.module(mcpModule({ tools, instructions: "Things is a list of things.", version: "1.2.3" }));
  const configured = await decl.configure();
  if (!configured.ok) return { ok: false, problems: configured.error.problems.map((p) => p.message) };
  const boot = configured.value.boot;

  const seen: Seen = { principal: "", correlation: "", query: "", auth: "", ran: 0 };
  const note = (i: { ctx: { principal?: { id: string }; correlation: string } | undefined; request: Request }): void => {
    seen.ran++;
    seen.principal = i.ctx?.principal?.id ?? "";
    seen.correlation = i.ctx?.correlation ?? "";
    seen.query = new URL(i.request.url).search.replace(/^\?/, "");
    seen.auth = i.request.headers.get("Authorization") ?? "";
  };
  const bound: BoundOperation[] = [
    bind(listOp, (i) => {
      note(i);
      const items = [];
      for (let n = 0; n < Math.min(i.query.limit, 2); n++) {
        items.push({ id: `th_${n + 1}`, name: i.query.label.join("+"), tags: [] });
      }
      return ok({ items });
    }),
    bind(getOp, (i) => {
      note(i);
      if (i.params.thingId === "missing") return err(serviceError(404, "THING_NOT_FOUND", "there is no such thing"));
      if (i.params.thingId === "broken") throw new Error("the database said no: secret detail");
      return ok({ id: i.params.thingId, name: "A thing", tags: [{ label: "blue" }] });
    }),
    bind(createOp, (i) => {
      note(i);
      return ok({ id: "th_new", name: i.body.name, tags: i.body.tags });
    }),
    bind(deleteOp, (i) => {
      note(i);
      return ok(undefined);
    }),
    bind(bigOp, (i) => {
      note(i);
      return ok({ text: "x".repeat(o.big ?? 0) });
    }),
  ];
  const declaredOps: OperationData[] = [listOp, getOp, createOp, deleteOp, bigOp];
  if (o.limited) {
    bound.push(bind(limitedOp, (i) => { note(i); return ok({ items: [] }); }));
    declaredOps.push(limitedOp);
  }
  if (o.odd) {
    bound.push(bind(publicOp, () => ok({ text: "" })), bind(operatorsOp, () => ok({ text: "" })));
    declaredOps.push(publicOp, operatorsOp);
  }
  const served = serveOperations(declaredOps, bound);
  if (!served.ok) return { ok: false, problems: served.error.problems.map((p) => p.message) };

  const resolver = new BearerContextResolver({ verifier: new JwtVerifier({ issuer: ISSUER, jwks, clock }), logger: logs });
  const built = declared.build(boot, {
    operations: bound,
    declared: declaredOps,
    ...(o.noResolver ? {} : { resolver }),
    ...(o.noLimit ? {} : { limit: o.limit ?? (async (s, next) => next(s)) }),
  });
  if (!built.ok) return { ok: false, problems: built.error.problems.map((p) => p.message) };

  const spans: RecordedSpan[] = [];
  const spanMw: HttpMiddleware = async (state, next) => {
    const root = fakeSpan(spans, "SERVER", `${state.method} ${state.rawPath}`, undefined, undefined);
    try {
      return await withActiveSpan(root, () => next(state));
    } finally {
      root.end();
    }
  };
  // the application's own routes are secured by the platform audience, as on any other route
  const appResolver = new BearerContextResolver({
    verifier: new JwtVerifier({ issuer: ISSUER, jwks, clock }),
  });
  const compiled = compileApp({
    routes: [...served.value, ...built.value.routes],
    resolver: appResolver,
    globalMiddleware: [spanMw],
    metrics: boot.metrics,
    logger: boot.logger,
    clock,
    ids: boot.ids,
  });
  if (!compiled.ok) return { ok: false, problems: compiled.error.problems.map((p) => p.message) };
  const listening = await createServerAdapter().listen(compiled.value.handler, { host: "127.0.0.1", port: 0 });
  if (!listening.ok) return { ok: false, problems: listening.error.problems.map((p) => p.message) };
  const server = listening.value;
  return {
    ok: true,
    rig: {
      base: server.url,
      seen,
      logs,
      spans,
      boot,
      declared,
      routes: built.value.routes,
      app: compiled.value,
      stop: () => server.close(500),
    },
  };
}

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: string;
  readonly json: Record<string, unknown> | undefined;
}

export async function send(
  rig: Rig,
  method: string,
  path: string,
  token: string | undefined,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const res = await fetch(`${rig.base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body } : {}),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = undefined;
  }
  return { status: res.status, headers: res.headers, body: text, json: parsed };
}

/** A request by the rules of the older revisions. */
export function old(rig: Rig, token: string | undefined, method: string, params?: unknown): Promise<Answer> {
  return send(
    rig,
    "POST",
    "/mcp",
    token,
    JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params !== undefined ? { params } : {}) }),
  );
}

/** A request by the 2026-07-28 rules. */
export function modern(rig: Rig, token: string, method: string, name?: string, params: Record<string, unknown> = {}): Promise<Answer> {
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  return send(rig, "POST", "/mcp", token, JSON.stringify({ jsonrpc: "2.0", id: "a", method, params: { ...params, _meta: meta } }), {
    "Mcp-Protocol-Version": "2026-07-28",
    "Mcp-Method": method,
    ...(name !== undefined ? { "Mcp-Name": name } : {}),
  });
}

export function result(a: Answer): Record<string, unknown> {
  const r = a.json?.["result"];
  if (typeof r !== "object" || r === null) throw new Error(`no result: ${a.status} ${a.body}`);
  return r as Record<string, unknown>;
}

export function rpcError(a: Answer): { code: number; message: string; data?: unknown } {
  const e = a.json?.["error"];
  if (typeof e !== "object" || e === null) throw new Error(`no error: ${a.status} ${a.body}`);
  return e as { code: number; message: string; data?: unknown };
}

export async function call(rig: Rig, token: string, name: string, args?: unknown): Promise<Record<string, unknown>> {
  return result(await old(rig, token, "tools/call", { name, ...(args !== undefined ? { arguments: args } : {}) }));
}

export function textOf(res: Record<string, unknown>, i = 0): string {
  const content = res["content"] as { text: string }[] | undefined;
  const block = content?.[i];
  if (block === undefined) throw new Error(`no content block ${i} in ${JSON.stringify(res)}`);
  return block.text;
}

export function toolNames(res: Record<string, unknown>): string[] {
  return (res["tools"] as { name: string }[]).map((t) => t.name);
}
