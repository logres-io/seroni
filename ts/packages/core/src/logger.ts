import { formatRfc3339, systemClock, type Clock } from "./clock.ts";
import type { Context } from "./context.ts";
import { Secret } from "./secret.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  readonly ts: string;
  readonly level: LogLevel;
  readonly msg: string;
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface Logger {
  debug(msg: string, fields?: Readonly<Record<string, unknown>>, ctx?: Context): void;
  info(msg: string, fields?: Readonly<Record<string, unknown>>, ctx?: Context): void;
  warn(msg: string, fields?: Readonly<Record<string, unknown>>, ctx?: Context): void;
  error(msg: string, fields?: Readonly<Record<string, unknown>>, ctx?: Context): void;
}

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function sanitizeValue(v: unknown): unknown {
  if (v instanceof Secret) return "[REDACTED]";
  if (v instanceof Error) return { name: v.name, message: v.message };
  if (Array.isArray(v)) return v.map(sanitizeValue);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      out[k] = sanitizeValue(val);
    }
    return out;
  }
  return v;
}

function buildRecord(
  clock: Clock,
  level: LogLevel,
  msg: string,
  fields?: Readonly<Record<string, unknown>>,
  ctx?: Context,
): LogRecord {
  const merged: Record<string, unknown> = {};
  if (ctx) {
    merged["client_id"] = ctx.client;
    merged["correlation_id"] = ctx.correlation;
    if (ctx.principal) merged["principal_id"] = ctx.principal.id;
    if (ctx.application) merged["application"] = ctx.application;
    if (ctx.causation) merged["causation_id"] = ctx.causation;
    if (ctx.execution) merged["execution_id"] = ctx.execution;
  }
  if (fields) {
    for (const [k, v] of Object.entries(fields)) {
      if (v !== undefined) {
        merged[k] = sanitizeValue(v);
      }
    }
  }
  return {
    ts: formatRfc3339(clock.now()),
    level,
    msg,
    fields: merged,
  };
}

export function jsonLogger(opts?: {
  readonly level?: LogLevel;
  readonly clock?: Clock;
  readonly write?: (line: string) => void;
}): Logger {
  const minRank = LEVEL_RANK[opts?.level ?? "info"];
  const clock = opts?.clock ?? systemClock();
  const write = opts?.write ?? ((line: string) => process.stdout.write(`${line}\n`));

  function emit(
    level: LogLevel,
    msg: string,
    fields?: Readonly<Record<string, unknown>>,
    ctx?: Context,
  ): void {
    if (LEVEL_RANK[level] < minRank) return;
    const rec = buildRecord(clock, level, msg, fields, ctx);
    write(JSON.stringify({ ts: rec.ts, level: rec.level, msg: rec.msg, ...rec.fields }));
  }

  return {
    debug: (msg, fields, ctx) => emit("debug", msg, fields, ctx),
    info: (msg, fields, ctx) => emit("info", msg, fields, ctx),
    warn: (msg, fields, ctx) => emit("warn", msg, fields, ctx),
    error: (msg, fields, ctx) => emit("error", msg, fields, ctx),
  };
}

export function textLogger(opts?: {
  readonly level?: LogLevel;
  readonly clock?: Clock;
  readonly write?: (line: string) => void;
}): Logger {
  const minRank = LEVEL_RANK[opts?.level ?? "info"];
  const clock = opts?.clock ?? systemClock();
  const write = opts?.write ?? ((line: string) => process.stdout.write(`${line}\n`));

  function emit(
    level: LogLevel,
    msg: string,
    fields?: Readonly<Record<string, unknown>>,
    ctx?: Context,
  ): void {
    if (LEVEL_RANK[level] < minRank) return;
    const rec = buildRecord(clock, level, msg, fields, ctx);
    const kv = Object.entries(rec.fields)
      .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
      .join(" ");
    write(`${rec.ts} ${level.toUpperCase()} ${rec.msg}${kv ? ` ${kv}` : ""}`);
  }

  return {
    debug: (msg, fields, ctx) => emit("debug", msg, fields, ctx),
    info: (msg, fields, ctx) => emit("info", msg, fields, ctx),
    warn: (msg, fields, ctx) => emit("warn", msg, fields, ctx),
    error: (msg, fields, ctx) => emit("error", msg, fields, ctx),
  };
}

export function noopLogger(): Logger {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  };
}

export interface MemoryLogger extends Logger {
  readonly records: readonly LogRecord[];
  clear(): void;
}

export function memoryLogger(clock: Clock = systemClock()): MemoryLogger {
  const entries: LogRecord[] = [];
  const push = (
    level: LogLevel,
    msg: string,
    fields?: Readonly<Record<string, unknown>>,
    ctx?: Context,
  ): void => {
    entries.push(buildRecord(clock, level, msg, fields, ctx));
  };
  return {
    get records(): readonly LogRecord[] {
      return entries;
    },
    clear(): void {
      entries.length = 0;
    },
    debug: (msg, fields, ctx) => push("debug", msg, fields, ctx),
    info: (msg, fields, ctx) => push("info", msg, fields, ctx),
    warn: (msg, fields, ctx) => push("warn", msg, fields, ctx),
    error: (msg, fields, ctx) => push("error", msg, fields, ctx),
  };
}
