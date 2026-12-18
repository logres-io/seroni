import {
  App,
  ClientId,
  CorrelationId,
  createContext,
  memoryEnvironment,
  memoryFileSystem,
  memoryLogger,
  type Boot,
  type Context,
  type MemoryLogger,
  type Result,
  type StartupError,
} from "@seroni/core";
import { FakeClock } from "@seroni/testing";
import { buildPushes, pushModule, pushRule, type Pushes, type Rule } from "../src/index.ts";

/** The 'current' key of conformance/push/tickets.json and mint.json: a TEST key, never configure it anywhere real. */
export const TICKET_SEED = "5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc";
export const TICKET_KEY = `test-2026-a:${TICKET_SEED}`;

export function ctxOf(client: string, principal?: string | null, permissions: readonly string[] = []): Context {
  return createContext({
    client: ClientId.of(client),
    correlation: CorrelationId.of("corr-1"),
    ...(principal !== undefined && principal !== null
      ? { principal: { id: principal as never, kind: "user", permissions: permissions as never } }
      : {}),
  });
}

export function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(`unexpected error: ${JSON.stringify(r.error)}`);
  return r.value;
}

export function mustRule(r: Rule | string): Rule {
  if (typeof r === "string") throw new Error(r);
  return r;
}

export const RULES: readonly Rule[] = [
  mustRule(pushRule("fulfil:order:{id}", { requires: ["fulfil:order:view"] })),
  mustRule(pushRule("fulfil:news", { requires: ["fulfil:news:view"] })),
  mustRule(pushRule("fulfil:user:{principal}")),
];

export interface Built {
  readonly result: Result<Pushes, StartupError>;
  readonly boot: Boot;
  readonly logs: MemoryLogger;
  readonly clock: FakeClock;
}

export interface BuildOptions {
  /** Environment beyond APP_ENV=test and the test ticket key; a value of "" removes a variable. */
  readonly env?: Record<string, string>;
  readonly rules?: readonly Rule[];
  readonly clock?: FakeClock;
  readonly application?: string;
}

/** Declares the push module on a memory App with a fake clock and builds it. */
export async function build(o: BuildOptions = {}): Promise<Built> {
  const clock = o.clock ?? FakeClock.atIso("2026-11-08T12:00:00Z");
  const logs = memoryLogger(clock);
  const env: Record<string, string> = { APP_ENV: "test", PUSH_TICKET_KEY: TICKET_KEY, ...(o.env ?? {}) };
  for (const [k, v] of Object.entries(env)) if (v === "") delete env[k];
  const app = App.declare({
    name: o.application ?? "fulfil",
    fs: memoryFileSystem({}),
    env: memoryEnvironment(env),
    clock,
    logger: logs,
  });
  const declared = app.module(pushModule(o.rules ?? []));
  const cfg = await app.configure();
  if (!cfg.ok) throw new Error(`configure: ${JSON.stringify(cfg.error)}`);
  return { result: buildPushes({ boot: cfg.value.boot, declared }), boot: cfg.value.boot, logs, clock };
}

/** {@link build}, which must succeed. */
export async function makePushes(o: BuildOptions = {}): Promise<{ pushes: Pushes; clock: FakeClock; logs: MemoryLogger }> {
  const b = await build(o);
  if (!b.result.ok) throw new Error(`build: ${JSON.stringify(b.result.error)}`);
  return { pushes: b.result.value, clock: b.clock, logs: b.logs };
}
