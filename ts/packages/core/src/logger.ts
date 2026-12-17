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

/**
 * The fields of a `Context` on a log line (tracing contract section 9): `client`, `correlation_id`, and
 * the principal, its kind, the actor, the application, the causation and execution ids when present.
 * Never a permission, an email or a name.
 */
export function contextLogFields(ctx: Context): Record<string, string> {
  const out: Record<string, string> = { client: ctx.client, correlation_id: ctx.correlation };
  if (ctx.principal !== undefined) {
    out["principal"] = ctx.principal.id;
    out["principal_kind"] = ctx.principal.kind.toUpperCase();
  }
  if (ctx.actor !== undefined) {
    out["actor"] = ctx.actor.id;
    out["actor_type"] = ctx.actor.type;
  }
  if (ctx.application !== undefined) out["application"] = ctx.application;
  if (ctx.causation !== undefined) out["causation_id"] = ctx.causation;
  if (ctx.execution !== undefined) out["execution_id"] = ctx.execution;
  return out;
}

function buildRecord(
  clock: Clock,
  level: LogLevel,
  msg: string,
  fields?: Readonly<Record<string, unknown>>,
  ctx?: Context,
): LogRecord {
  const merged: Record<string, unknown> = ctx !== undefined ? contextLogFields(ctx) : {};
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

export interface LoggerOptions {
  /** The lowest level written (default `info`). */
  readonly level?: LogLevel;
  readonly clock?: Clock;
  /** Where a line goes; the standard error stream when absent, so that a command's output stays its own. */
  readonly write?: (line: string) => void;
}

function lineLogger(opts: LoggerOptions | undefined, format: (rec: LogRecord) => string): Logger {
  const minRank = LEVEL_RANK[opts?.level ?? "info"];
  const clock = opts?.clock ?? systemClock();
  const write = opts?.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const at =
    (level: LogLevel): Logger["info"] =>
    (msg, fields, ctx) => {
      if (LEVEL_RANK[level] >= minRank) write(format(buildRecord(clock, level, msg, fields, ctx)));
    };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

/** One JSON object per line: `time`, `level` (`INFO`), `msg`, then the fields, as Go's and Java's loggers write it. */
export function jsonLogger(opts?: LoggerOptions): Logger {
  return lineLogger(opts, (rec) =>
    JSON.stringify({ time: rec.ts, level: rec.level.toUpperCase(), msg: rec.msg, ...rec.fields }),
  );
}

function textValue(v: unknown): string {
  const s = typeof v === "string" ? v : (JSON.stringify(v) ?? String(v));
  return s === "" || /[\s"=\p{C}]/u.test(s) ? JSON.stringify(s) : s;
}

/** `time=... level=INFO msg="..." key=value`, for a terminal. */
export function textLogger(opts?: LoggerOptions): Logger {
  return lineLogger(opts, (rec) =>
    Object.entries({ time: rec.ts, level: rec.level.toUpperCase(), msg: rec.msg, ...rec.fields })
      .map(([k, v]) => `${textValue(k)}=${textValue(v)}`)
      .join(" "),
  );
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
