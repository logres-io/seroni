import { err, ok, serviceError, App, ClientId, CorrelationId, createContext, memoryEnvironment, memoryFileSystem, memoryLogger, type Context, type MemoryLogger } from "@seroni/core";
import { TestClient, compileApp, type ContextResolver, type Route } from "@seroni/http";
import { buildPushes, pushModule, publicPushRule, pushRule, type Pushes, type Rule } from "@seroni/push-server";
import { FakeClock } from "@seroni/testing";
import { contextKey, h, pagePolicy, type Flash, type Html, type Look } from "@seroni/views";
import { buildUi, type Ui, type UiOptions } from "../src/index.ts";

const SPRITE = contextKey<string>("test.sprite");

/** A look with just enough markup to see where each part lands (the kit's own look is not in @seroni/kit yet). */
export const testLook: Look = {
  stylesheet: () => "kit.css",
  context: (cx, assets) => cx.with(SPRITE, assets.spriteUrl()),
  htmlAttrs: () => ({}),
  main: (children) => h("main", { class: "test-main" }, children),
  flashStack: (id, children) => h("div", { id, class: "test-flashes" }, children),
  flashMessage: (f: Flash) =>
    h("div", { class: `fc-flash-${f.kind ?? "success"}` }, h("strong", null, f.summary), f.detail === undefined || f.detail === "" ? null : h("p", null, f.detail)),
};

/** Builds the module in `environment`, which must succeed; the log is the second value. */
export function built(environment: string, options: Partial<UiOptions> = {}): { ui: Ui; logs: MemoryLogger } {
  const logs = memoryLogger();
  const r = buildUi(environment, logs, { look: testLook, ...options });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return { ui: r.value, logs };
}

/** A document of the module's views for `GET /`. */
export async function document(ui: Ui, path = "/"): Promise<{ csp: string; body: string }> {
  const res = await ui.views.page(new Request(`http://localhost${path}`), "T", h("p", null, "x"));
  return { csp: res.headers.get("Content-Security-Policy") ?? "", body: await res.text() };
}

/** A caller is `x-principal` (and `x-permissions`, comma separated) of client acme; no header, no Context. */
export const headerResolver: ContextResolver = {
  resolve: async (req) => {
    const principal = req.headers.get("x-principal");
    if (principal === null) return err(serviceError(401, "UNAUTHENTICATED", "authentication required"));
    const perms = (req.headers.get("x-permissions") ?? "").split(",").filter((p) => p !== "");
    return ok(ctxOf("acme", principal, perms));
  },
};

export function ctxOf(client: string, principal: string, permissions: readonly string[] = []): Context {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-1"),
    principal: { id: principal as never, kind: "user", permissions: permissions as never },
  });
}

/** An application served over `routes` with the header resolver. */
export function serve(routes: readonly Route[]): TestClient {
  const app = compileApp({ routes, resolver: headerResolver });
  if (!app.ok) throw new Error(JSON.stringify(app.error));
  return new TestClient(app.value.handler);
}

/** A test key for push tickets: never configure it anywhere real. */
export const TICKET_KEY = "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc";

function mustRule(r: Rule | string): Rule {
  if (typeof r === "string") throw new Error(r);
  return r;
}

/** The push module as an application "orders" has it: a rule each for a principal's own topic, a client's board and a public one. */
export async function makePushes(extraRules: readonly (Rule | string)[] = []): Promise<Pushes> {
  const clock = FakeClock.atIso("2026-12-18T08:00:00Z");
  const app = App.declare({
    name: "orders",
    fs: memoryFileSystem({}),
    env: memoryEnvironment({ APP_ENV: "test", PUSH_TICKET_KEY: TICKET_KEY }),
    clock,
    logger: memoryLogger(clock),
  });
  const declared = app.module(
    pushModule([
      mustRule(pushRule("orders:user:{principal}")),
      mustRule(pushRule("orders:client:{client}:board", { requires: ["orders:board:read"] })),
      mustRule(publicPushRule("orders:announcements")),
      ...extraRules.map(mustRule),
    ]),
  );
  const cfg = await app.configure();
  if (!cfg.ok) throw new Error(JSON.stringify(cfg.error));
  const r = buildPushes({ boot: cfg.value.boot, declared });
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

export type { Html };

/** The page policy of a document with these options, as the views compute it. */
export function pagePolicyOf(o: Parameters<typeof pagePolicy>[0]): string {
  const r = pagePolicy(o);
  if (!r.ok) throw new Error(r.error);
  return r.value;
}
