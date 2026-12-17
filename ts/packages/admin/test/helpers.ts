import assert from "node:assert/strict";
import {
  App,
  ApplicationCode,
  ClientId,
  CorrelationId,
  PrincipalId,
  createContext,
  err,
  ok,
  serviceError,
  type Boot,
  type Context,
  type Declaring,
  type Logger,
  type Permission,
  type Result,
} from "@seroni/core";
import { TestClient, compileApp, type ContextResolver, type HttpMethod, type Route } from "@seroni/http";
import { serveOperations, type BoundOperation } from "@seroni/openapi";
import { FakeClock } from "@seroni/testing";
import type { Admin } from "../src/index.ts";

export const NOW = "2026-12-04T12:00:00.000Z";

export function must<T>(r: Result<T, unknown>): T {
  assert.ok(r.ok, r.ok ? "" : JSON.stringify(r.error));
  return r.value;
}

export interface LogLine {
  readonly level: string;
  readonly msg: string;
  readonly fields?: Readonly<Record<string, unknown>> | undefined;
}

export function logging(): { readonly logger: Logger; readonly lines: LogLine[] } {
  const lines: LogLine[] = [];
  const at = (level: string) => (msg: string, fields?: Readonly<Record<string, unknown>>) => {
    lines.push({ level, msg, fields });
  };
  return { logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }, lines };
}

export function code(text: string): ApplicationCode {
  return must(ApplicationCode.parse(text));
}

export interface BootOptions {
  readonly application?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly logger?: Logger;
  readonly clock?: FakeClock;
}

export async function boot<M>(
  modules: (declare: Declaring) => M,
  opts: BootOptions = {},
): Promise<{ readonly boot: Boot; readonly handles: M; readonly clock: FakeClock }> {
  const env: Readonly<Record<string, string>> = { APP_ENV: "test", ...opts.env };
  const clock = opts.clock ?? FakeClock.atIso(NOW);
  const missing = async () => err("not-found" as const);
  const declaring = App.declare({
    name: opts.application ?? "orders",
    clock,
    logger: opts.logger ?? logging().logger,
    env: { get: (k) => env[k] },
    fs: { readText: missing, readBytes: missing, listFiles: missing, exists: async () => false } as never,
  });
  const handles = modules(declaring);
  const configured = await declaring.configure();
  return { boot: must(configured).boot, handles, clock };
}

/** Who sends a request: set per call in the `x-caller` header. */
export interface Caller {
  readonly tier?: string | undefined;
  readonly permissions: readonly string[];
  readonly client?: string;
  readonly principal?: string;
}

/** What a signed-in caller's Context is. The tier has no member of its own in core's Context yet. */
export function contextOf(c: Caller, correlation: CorrelationId = CorrelationId.of("corr-1")): Context {
  const ctx = createContext({
    client: ClientId.of(c.client ?? "acme"),
    correlation,
    principal: {
      id: PrincipalId.of(c.principal ?? "usr_ann"),
      kind: "user",
      permissions: c.permissions as readonly Permission[],
    },
  });
  return c.tier === undefined ? ctx : ({ ...ctx, tier: c.tier } as Context);
}

const resolver: ContextResolver = {
  async resolve(request, correlation) {
    const raw = request.headers.get("x-caller");
    return raw === null
      ? err(serviceError(401, "UNAUTHENTICATED", "sign in"))
      : ok(contextOf(JSON.parse(raw) as Caller, correlation));
  },
};

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly json: Readonly<Record<string, unknown>>;
  readonly code: string | undefined;
  readonly message: string | undefined;
}

export interface Server {
  send(caller: Caller | undefined, method: string, path: string, body?: unknown): Promise<Answer>;
}

/** Serves the admin operations over the real HTTP stack. */
export async function serve(
  admin: Admin,
  b: Boot,
  bound: readonly BoundOperation[],
  routes: readonly Route[] = [],
): Promise<Server> {
  const own = must(admin.build(b));
  const served = must(serveOperations(admin.operations, [...own, ...bound]));
  const app = must(compileApp({ routes: [...served, ...routes], resolver }));
  const client = new TestClient(app);
  return {
    async send(caller, method, path, body) {
      const res = await client.send({
        method: method as HttpMethod,
        path,
        headers: {
          ...(caller !== undefined ? { "x-caller": JSON.stringify(caller) } : {}),
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // a file or an empty answer
      }
      return {
        status: res.status,
        headers: res.headers,
        text,
        json,
        code: (json["error"] ?? json["code"]) as string | undefined,
        message: json["message"] as string | undefined,
      };
    },
  };
}
