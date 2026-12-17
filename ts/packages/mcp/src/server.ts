import {
  activeSpan,
  hasPermission,
  serviceError,
  withCorrelation,
  type Clock,
  type Context,
  type CounterFamily,
  type Logger,
  type Permission,
  type TimerFamily,
} from "@seroni/core";
import { problem, type HttpMiddleware, type ResourceAudience, type ResourceResolver, type Route } from "@seroni/http";
import type { BoundOperation, OperationResult } from "@seroni/openapi";
import type { ParamSpec, ToolSpec } from "./schema.ts";

export const REVISION_STATELESS = "2026-07-28";
const REVISION_LATEST_OLD = "2025-11-25";
const OLD_REVISIONS: readonly string[] = [REVISION_LATEST_OLD, "2025-06-18", "2025-03-26"];
const ALL_REVISIONS: readonly string[] = [REVISION_STATELESS, ...OLD_REVISIONS];

const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

const CODE_PARSE_ERROR = -32700;
const CODE_INVALID_REQUEST = -32600;
const CODE_METHOD_NOT_FOUND = -32601;
const CODE_INVALID_PARAMS = -32602;
const CODE_HEADER_MISMATCH = -32020;
const CODE_UNSUPPORTED_VERSION = -32022;

const HEADER_PROTOCOL_VERSION = "Mcp-Protocol-Version";
const HEADER_METHOD = "Mcp-Method";
const HEADER_NAME = "Mcp-Name";
const LIST_TTL_MS = 300_000;
const WELL_KNOWN = "/.well-known/oauth-protected-resource";
const NO_CONTENT_TEXT = "Done. The operation returned no content.";

type Json = Record<string, unknown>;

export interface ServerConfig {
  readonly path: string;
  readonly issuer: string;
  /** The canonical `mcp.public-url`: the audience a token must name (section 4.4). */
  readonly resource: string;
  /** Names the transition setting when it is on, empty otherwise. */
  readonly issuerAllowedBy: string;
  readonly origins: readonly string[];
  readonly maxResultBytes: number;
  readonly maxBodyBytes: number;
  readonly door: string;
  readonly appName: string;
  readonly version: string;
  readonly instructions: string;
  readonly specs: readonly ToolSpec[];
}

export interface ServerDeps {
  readonly logger: Logger;
  readonly clock: Clock;
  readonly requests: CounterFamily;
  readonly calls: CounterFamily;
  readonly durations: TimerFamily;
  readonly resolver: ResourceResolver;
  readonly limit?: HttpMiddleware;
  readonly bound: ReadonlyMap<string, BoundOperation>;
}

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const clip = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);

function methodLabel(method: string): string {
  switch (method) {
    case "server/discover":
    case "initialize":
    case "ping":
    case "tools/list":
    case "tools/call":
      return method;
  }
  return "other";
}

/** Decodes a header that mirrors a request value: plain, or `=?base64?...?=` for a value that is not ASCII. */
function headerValue(v: string): string {
  if (v.startsWith("=?base64?") && v.endsWith("?=")) {
    try {
      const bin = atob(v.slice("=?base64?".length, -2));
      return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
    } catch {
      return v;
    }
  }
  return v;
}

function hasBearer(req: Request): boolean {
  const h = req.headers.get("Authorization") ?? "";
  const i = h.indexOf(" ");
  return i > 0 && h.slice(0, i).toLowerCase() === "bearer" && h.slice(i + 1).trim() !== "";
}

const jsonResponse = (status: number, body: unknown, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** The text of the request body, or a response when it is over the limit. */
async function readBody(req: Request, limit: number): Promise<{ text: string } | { response: Response }> {
  const tooLarge = (): { response: Response } => ({
    response: problem(serviceError(413, "PAYLOAD_TOO_LARGE", "request body exceeds maximum size"), { Connection: "close" }),
  });
  const declared = Number(req.headers.get("Content-Length"));
  if (req.headers.has("Content-Length") && Number.isFinite(declared) && declared > limit) return tooLarge();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (req.body !== null) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return tooLarge();
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { text: "\u0000" }; // not valid UTF-8: a parse error below
  }
}

/** What one request is served with. */
interface Call {
  readonly req: Request;
  readonly ctx: Context;
  id: unknown;
  hasId: boolean;
  method: string;
  params: Json | undefined;
  meta: Json;
  modern: boolean;
}

/** Scalars as text: a JSON string, number or boolean, or an array of them when `list`. */
function scalars(v: unknown, list: boolean): unknown[] | undefined {
  if (list && Array.isArray(v)) {
    const out: unknown[] = [];
    for (const item of v) {
      if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") return undefined;
      out.push(item);
    }
    return out;
  }
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? [v] : undefined;
}

interface ToolRequest {
  readonly path: Record<string, unknown>;
  readonly query: Record<string, unknown>;
  readonly body?: unknown;
}

/**
 * Turns a tool call's arguments into the operation's request. What it cannot place is returned as
 * problems; everything else is the operation's to validate, as for an HTTP request.
 */
function toolRequest(sp: ToolSpec, args: Json): { request: ToolRequest } | { problems: Map<string, string> } {
  const problems = new Map<string, string>();
  const note = (field: string, text: string): void => {
    if (!problems.has(field)) problems.set(field, text);
  };
  const path: Record<string, unknown> = {};
  const query: Record<string, unknown> = {};
  const known = new Set<string>();
  for (const p of sp.params as readonly ParamSpec[]) {
    known.add(p.name);
    const v = args[p.name];
    if (v === undefined || v === null) {
      if (p.inPath) note(p.name, "REQUIRED: is required");
      continue; // an absent query parameter is the operation's to accept or refuse
    }
    const values = scalars(v, p.list);
    if (values === undefined) {
      note(
        p.name,
        p.list ? "INVALID: must be a list of strings, numbers or booleans" : "INVALID: must be a string, a number or a boolean",
      );
    } else if (p.inPath && values[0] === "") {
      note(p.name, "REQUIRED: is required");
    } else if (p.inPath) {
      path[p.name] = values[0];
    } else {
      query[p.name] = p.list ? values : values[0];
    }
  }
  let body: unknown;
  if (sp.hasBody) {
    known.add("body");
    if (Object.hasOwn(args, "body")) body = args["body"];
    else note("body", "REQUIRED: is required");
  }
  for (const name of Object.keys(args).sort()) {
    if (!known.has(name)) note(clip(name, 100), "UNKNOWN: the tool takes no such argument");
  }
  if (problems.size > 0) return { problems };
  return { request: { path, query, ...(sp.hasBody ? { body } : {}) } };
}

const textBlocks = (...texts: string[]): unknown[] => texts.map((text) => ({ type: "text", text }));

function envelopeCode(body: string): string {
  try {
    const e = JSON.parse(body) as unknown;
    return isObj(e) && typeof e["error"] === "string" ? e["error"] : "";
  } catch {
    return "";
  }
}

/** The routes of the endpoint: the endpoint itself, a 405 for its other methods, and the metadata. */
export function endpointRoutes(cfg: ServerConfig, deps: ServerDeps): readonly Route[] {
  const byName = new Map(cfg.specs.map((s) => [s.tool.name, s] as const));
  const serverInfo = { name: cfg.appName, version: cfg.version };
  const slash = cfg.resource.indexOf("://") + 3;
  const pathAt = cfg.resource.indexOf("/", slash);
  const origin = pathAt < 0 ? cfg.resource : cfg.resource.slice(0, pathAt);
  const resourcePath = pathAt < 0 ? "" : cfg.resource.slice(pathAt).replace(/\/$/, "");
  const challenge = `resource_metadata="${origin}${WELL_KNOWN}${resourcePath}"`;
  const scopes = [cfg.door];
  for (const s of cfg.specs) if (!scopes.includes(s.permission)) scopes.push(s.permission);
  const metadata = JSON.stringify({
    resource: cfg.resource,
    authorization_servers: [cfg.issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ["header"],
    resource_name: cfg.appName,
  });
  const audience: ResourceAudience = { resource: cfg.resource, issuerAllowedBy: cfg.issuerAllowedBy };
  const { requests, calls, durations, logger, clock } = deps;

  const insufficient = (p: string): Response =>
    problem(serviceError(403, "FORBIDDEN", `this needs the permission ${p}`), {
      "WWW-Authenticate": `Bearer error="insufficient_scope", scope="${p}", ${challenge}`,
    });

  const result = (c: Call, label: string, body: Json): Response => {
    if (!c.modern) return reply(c, label, body);
    return reply(c, label, { resultType: "complete", ...body, _meta: { [META_SERVER_INFO]: serverInfo } });
  };
  const reply = (c: Call, label: string, body: unknown): Response => {
    requests.labels(label, "ok").inc();
    return jsonResponse(200, { jsonrpc: "2.0", id: c.id, result: body });
  };
  const fail = (c: Pick<Call, "id" | "hasId">, label: string, status: number, code: number, message: string, data?: unknown): Response => {
    requests.labels(label, "error").inc();
    const id = c.hasId && (typeof c.id === "string" || typeof c.id === "number") ? c.id : null;
    return jsonResponse(status, {
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    });
  };
  const accepted = (label: string): Response => {
    requests.labels(label, "ok").inc();
    return new Response(null, { status: 202 });
  };
  const supportedData = (requested: string): Json => ({ supported: ALL_REVISIONS, requested: clip(requested, 32) });
  const visibleTo = (ctx: Context): ToolSpec[] => cfg.specs.filter((s) => hasPermission(ctx, s.permission as Permission));

  const listTools = (c: Call): Response => {
    if (c.params !== undefined && "cursor" in c.params) {
      return fail(c, "tools/list", 200, CODE_INVALID_PARAMS, "Invalid cursor");
    }
    const body: Json = { tools: visibleTo(c.ctx).map((s) => s.listed) };
    if (c.modern) {
      body["ttlMs"] = LIST_TTL_MS;
      body["cacheScope"] = "private";
    }
    return result(c, "tools/list", body);
  };

  const callTool = async (c: Call): Promise<Response> => {
    const label = "tools/call";
    const name = c.params?.["name"];
    if (typeof name !== "string" || name === "") {
      return fail(c, label, 200, CODE_INVALID_PARAMS, "a tool call needs a name and, when the tool takes any, an arguments object");
    }
    const sp = byName.get(name);
    if (sp === undefined) return fail(c, label, 200, CODE_INVALID_PARAMS, `Unknown tool: ${clip(name, 64)}`);
    if (c.modern && headerValue(c.req.headers.get(HEADER_NAME) ?? "") !== name) {
      return fail(c, label, 400, CODE_HEADER_MISMATCH, "the Mcp-Name header does not match the tool's name");
    }
    activeSpan()?.setAttributes({ "fw.mcp.tool": sp.tool.name });
    if (!hasPermission(c.ctx, sp.permission as Permission)) {
      requests.labels(label, "refused").inc();
      return insufficient(sp.permission);
    }
    const args = c.params?.["arguments"];
    if (args !== undefined && args !== null && !isObj(args)) {
      return fail(c, label, 200, CODE_INVALID_PARAMS, "arguments must be an object");
    }
    const bound = deps.bound.get(sp.operationId);
    if (bound === undefined) throw new Error(`the operation ${sp.operationId} of tool ${sp.tool.name} is not bound`);

    const start = clock.monotonicMs();
    const built = toolRequest(sp, isObj(args) ? args : {});
    let res: OperationResult | undefined;
    if ("request" in built) {
      res = await bound.call({
        context: c.ctx,
        path: built.request.path,
        query: built.request.query,
        ...("body" in built.request ? { body: built.request.body } : {}),
        request: c.req,
        maxResponseBytes: cfg.maxResultBytes,
      });
    }
    const took = clock.monotonicMs() - start;

    const out: Json = {};
    let code = "";
    let failed = true;
    if (!("request" in built)) {
      code = "VALIDATION";
      out["content"] = textBlocks(
        JSON.stringify({ error: "VALIDATION", message: "request is invalid", details: Object.fromEntries(built.problems) }),
      );
    } else if (res !== undefined && res.tooLarge) {
      code = "RESULT_TOO_LARGE";
      const message = `the result is larger than ${cfg.maxResultBytes} bytes and was not returned; ask for less (a filter or a smaller page)`;
      out["content"] = textBlocks(
        JSON.stringify({ error: code, message: sp.tool.writes ? `the operation ran and its change was made, but ${message}` : message }),
      );
    } else if (res !== undefined && (res.status < 200 || res.status > 299)) {
      code = envelopeCode(res.body);
      const texts = [res.body];
      const after = res.headers.get("Retry-After") ?? "";
      if (/^\d+$/.test(after) && Number(after) > 0) texts.push(`Retry after ${Number(after)} seconds.`);
      out["content"] = textBlocks(...texts);
    } else if (res !== undefined && res.body === "") {
      failed = false;
      out["content"] = textBlocks(NO_CONTENT_TEXT);
    } else if (res !== undefined) {
      failed = false;
      out["content"] = textBlocks(res.body);
      if (sp.hasOutput) {
        try {
          out["structuredContent"] = JSON.parse(res.body) as unknown;
        } catch {
          // not JSON: the text block stands alone
        }
      }
    }
    if (failed) out["isError"] = true;

    const fields: Record<string, unknown> = {
      tool: sp.tool.name,
      operation: sp.operationId,
      status: res?.status ?? 0,
      took_ms: Math.round(took),
    };
    if (failed) fields["error_code"] = code;
    calls.labels(sp.tool.name, failed ? "error" : "ok").inc();
    durations.labels(sp.tool.name).recordMs(took);
    logger.info("tool call", fields, c.ctx);
    return result(c, label, out);
  };

  const serve = async (req: Request, ctx: Context | undefined): Promise<Response> => {
    if (ctx === undefined) return problem(serviceError(401, "UNAUTHENTICATED", "authentication required"));
    if (!hasPermission(ctx, cfg.door as Permission)) {
      requests.labels("-", "refused").inc();
      return insufficient(cfg.door);
    }
    const body = await readBody(req, cfg.maxBodyBytes);
    if ("response" in body) return body.response;
    const idless = { id: undefined, hasId: false };
    if (body.text.trimStart().startsWith("[")) {
      return fail(idless, "-", 400, CODE_INVALID_REQUEST, "a batch is not accepted; send one message");
    }
    let msg: unknown;
    try {
      msg = JSON.parse(body.text);
    } catch {
      return fail(idless, "-", 400, CODE_PARSE_ERROR, "the body is not valid JSON");
    }
    if (!isObj(msg) || (msg["method"] !== undefined && typeof msg["method"] !== "string")) {
      return fail(idless, "-", 400, CODE_INVALID_REQUEST, "the body is not a JSON-RPC message");
    }
    const hasId = Object.hasOwn(msg, "id");
    const id = msg["id"];
    const header = req.headers.get(HEADER_PROTOCOL_VERSION) ?? "";
    if (msg["jsonrpc"] !== "2.0" || (hasId && typeof id !== "string" && !(typeof id === "number" && Number.isFinite(id)))) {
      return fail(idless, "-", 400, CODE_INVALID_REQUEST, "the body is not a JSON-RPC 2.0 message");
    }
    const method = msg["method"];
    if (method === undefined || method === "") {
      // a response sent by the client: there is nothing it could answer
      const answered = msg["result"] !== undefined || msg["error"] !== undefined;
      if (!answered || header === REVISION_STATELESS) {
        return fail({ id, hasId }, "-", 400, CODE_INVALID_REQUEST, "the message has no method");
      }
      return accepted("notification");
    }
    if (!hasId) return accepted("notification");
    const label = methodLabel(method as string);
    activeSpan()?.setAttributes({ "fw.mcp.method": label });
    const c: Call = { req, ctx, id, hasId, method: method as string, params: undefined, meta: {}, modern: false };
    const rawParams = msg["params"];
    if (rawParams !== undefined && rawParams !== null) {
      if (!isObj(rawParams)) return fail(c, label, 200, CODE_INVALID_PARAMS, "params must be an object");
      c.params = rawParams;
      const m = rawParams["_meta"];
      if (m !== undefined && m !== null) {
        if (!isObj(m)) return fail(c, label, 200, CODE_INVALID_PARAMS, "params must be an object");
        c.meta = m;
      }
    }
    c.modern = Object.hasOwn(c.meta, META_PROTOCOL_VERSION) && c.method !== "initialize";
    if (c.modern) {
      const v = c.meta[META_PROTOCOL_VERSION];
      const version = typeof v === "string" ? v : "";
      if (header === "" || header !== version) {
        return fail(c, label, 400, CODE_HEADER_MISMATCH, "the MCP-Protocol-Version header does not match the request's protocol version");
      }
      if (version !== REVISION_STATELESS) {
        return fail(c, label, 400, CODE_UNSUPPORTED_VERSION, "Unsupported protocol version", supportedData(version));
      }
      if ((req.headers.get(HEADER_METHOD) ?? "") !== c.method) {
        return fail(c, label, 400, CODE_HEADER_MISMATCH, "the Mcp-Method header does not match the request's method");
      }
      if (!Object.hasOwn(c.meta, META_CLIENT_CAPABILITIES)) {
        return fail(c, label, 400, CODE_INVALID_PARAMS, `Missing ${META_CLIENT_CAPABILITIES}`);
      }
    } else if (header !== "" && !ALL_REVISIONS.includes(header)) {
      return fail(c, label, 400, CODE_INVALID_REQUEST, "Unsupported protocol version", supportedData(header));
    }
    switch (c.method) {
      case "server/discover":
        if (c.modern) {
          return result(c, label, {
            supportedVersions: ALL_REVISIONS,
            capabilities: { tools: {} },
            ...(cfg.instructions !== "" ? { instructions: cfg.instructions } : {}),
            ttlMs: LIST_TTL_MS,
            cacheScope: "public",
          });
        }
        break;
      case "initialize": {
        const asked = c.params?.["protocolVersion"];
        const version = typeof asked === "string" && OLD_REVISIONS.includes(asked) ? asked : REVISION_LATEST_OLD;
        return reply(c, label, {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo,
          ...(cfg.instructions !== "" ? { instructions: cfg.instructions } : {}),
        });
      }
      case "ping":
        if (!c.modern) return reply(c, label, {});
        break;
      case "tools/list":
        return listTools(c);
      case "tools/call":
        return callTool(c);
    }
    return fail(c, label, c.modern ? 404 : 200, CODE_METHOD_NOT_FOUND, "Method not found");
  };

  /** Acts on the endpoint's path only, before the caller is resolved (contract sections 3.3, 4.1 and 4.2). */
  const guard: HttpMiddleware = async (state, next) => {
    const asked = state.request.headers.get("Origin");
    if (asked !== null && asked !== "" && !cfg.origins.includes(asked)) {
      requests.labels("-", "refused").inc();
      state.errorCode = "ORIGIN_NOT_ALLOWED";
      return problem(serviceError(403, "ORIGIN_NOT_ALLOWED", "this origin may not call the MCP endpoint"));
    }
    if (state.method === "POST" && !hasBearer(state.request)) {
      requests.labels("-", "refused").inc();
      state.errorCode = "UNAUTHENTICATED";
      return problem(serviceError(401, "UNAUTHENTICATED", "a bearer token is required"), {
        "WWW-Authenticate": `Bearer ${challenge}`,
      });
    }
    const res = await next(state);
    if (res.status === 401) res.headers.set("WWW-Authenticate", `Bearer ${challenge}`);
    return res;
  };

  const resolve: HttpMiddleware = async (state, next) => {
    const r = await deps.resolver.resolveResource(state.request, state.correlationId, state, audience);
    if (!r.ok) {
      state.errorCode = r.error.code;
      return problem(r.error);
    }
    state.context = withCorrelation(r.value, state.correlationId);
    return next(state);
  };

  const notAllowed = (): Response =>
    problem(serviceError(405, "METHOD_NOT_ALLOWED", "method not allowed for this path"), { Allow: "POST" });
  const metadataResponse = (): Response =>
    new Response(metadata, {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
    });
  const common = { module: "mcp", auth: "public" } as const;
  const endpoint = (method: "POST" | "GET" | "DELETE"): Route => ({
    method,
    path: cfg.path,
    ...common,
    middleware: method === "POST" ? [guard, resolve, ...(deps.limit !== undefined ? [deps.limit] : [])] : [guard],
    handler: method === "POST" ? (req, c) => serve(req, c.ctx) : () => notAllowed(),
  });
  const wellKnown = (path: string): Route => ({
    method: "GET",
    path,
    ...common,
    middleware: [],
    handler: () => metadataResponse(),
  });
  return [endpoint("POST"), endpoint("GET"), endpoint("DELETE"), wellKnown(`${WELL_KNOWN}${cfg.path}`), wellKnown(WELL_KNOWN)];
}

export function toolsDocument(specs: readonly ToolSpec[]): string {
  return `${JSON.stringify({ tools: specs.map((s) => s.listed) }, null, "\t")}\n`;
}
