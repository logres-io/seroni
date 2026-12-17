import { Secret } from "./secret.ts";

/** The log field names of an error (tracing contract section 9, rule 7); the same as Go's `errlog` and Java's `ErrorLog`. */
export const ErrorKey = {
  error: "error",
  type: "error_type",
  code: "error_code",
  kind: "error_kind",
  origin: "error_origin",
  cause: "error_cause",
  causeType: "error_cause_type",
} as const;

/** An error with fields worth their own keys. They must be safe to log: codes, names and ids, never a message's details or a value a caller sent. */
export interface ErrorFielder {
  logFields(): Readonly<Record<string, string>>;
}

/** Where an error was made: the function, the file's base name and the line. Code, never data. */
export interface ErrorOrigin {
  readonly func: string;
  readonly file: string;
  readonly line: number;
}

export function formatOrigin(o: ErrorOrigin | undefined): string {
  return o === undefined || o.func === "" ? "" : `${o.func} (${o.file}:${o.line})`;
}

const FRAME = /^\s*at (?:async )?(?:(.+?) \()?(?:.*[\\/])?([^\\/():]+?):(\d+):\d+\)?\s*$/;

/** The origin `skip` frames above the function that calls this: `hereOrigin(0)` is that function. For an error class's constructor, call it with the constructor's own frames to skip. */
export function hereOrigin(skip = 0): ErrorOrigin | undefined {
  const lines = (new Error().stack ?? "").split("\n").slice(1);
  const line = lines[skip + 1];
  const m = line === undefined ? null : FRAME.exec(line);
  if (m === null) return undefined;
  return { func: m[1] ?? "<anonymous>", file: m[2] ?? "", line: Number(m[3]) };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

const CONTEXT_CLASSES = new Set(["Error", "AggregateError"]);

/** True for an error that only adds context around its `cause` (a plain `new Error(msg, { cause })`). */
function isContext(e: unknown): boolean {
  return e instanceof Error && e.cause !== undefined && e.cause !== null && CONTEXT_CLASSES.has(e.constructor?.name ?? "Error");
}

/** The first error of the chain that is not context added around another error, so a database error under "loading order 7" is named as the database error. "" for null or undefined. */
export function errorType(err: unknown): string {
  let cur: unknown = err;
  const seen = new Set<unknown>();
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (isContext(cur)) {
      cur = (cur as Error).cause;
      continue;
    }
    if (cur instanceof Error) {
      const ctor = cur.constructor?.name;
      return ctor !== undefined && ctor !== "" && ctor !== "Object" ? ctor : cur.name || "Error";
    }
    if (cur instanceof Secret) return "Secret";
    return isObject(cur) ? (cur.constructor?.name ?? "Object") : typeof cur;
  }
  return "";
}

function messageOf(e: unknown): string {
  if (e instanceof Secret) return "[REDACTED]";
  if (e instanceof Error) return e.message;
  if (isObject(e) && typeof e["message"] === "string") return e["message"];
  if (e === undefined || e === null) return "";
  return typeof e === "string" ? e : isObject(e) ? "" : String(e);
}

/** The error's whole text with the context added while it was returned: the messages of the error and of its causes, outermost first, joined with ": ". A `Secret` anywhere in the chain is "[REDACTED]". */
export function errorText(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof Secret) {
      parts.push("[REDACTED]");
      break;
    }
    const msg = messageOf(cur);
    if (msg !== "") parts.push(msg);
    cur = cur instanceof Error ? cur.cause : isObject(cur) && "cause" in cur ? cur["cause"] : undefined;
  }
  return parts.join(": ");
}

function fielderOf(err: unknown): ErrorFielder | undefined {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (isObject(cur) && typeof cur["logFields"] === "function") return cur as unknown as ErrorFielder;
    cur = cur instanceof Error ? cur.cause : undefined;
  }
  return undefined;
}

/** Where `err`, or the first error in its chain that says (an `origin` string or an `ErrorOrigin`), was made; "" when none does. */
export function originOf(err: unknown): string {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (isObject(cur)) {
      const o = cur["origin"];
      if (typeof o === "string" && o !== "") return o;
      if (isObject(o) && typeof o["func"] === "string") return formatOrigin(o as unknown as ErrorOrigin);
    }
    cur = cur instanceof Error ? cur.cause : undefined;
  }
  return "";
}

/** True when `err`, or an error it wraps, says the framework already logged it (`reported: true`, or `logged: true` on a `ServiceError`): one failure, one ERROR line. */
export function isReported(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (isObject(cur) && (cur["reported"] === true || cur["logged"] === true)) return true;
    cur = cur instanceof Error ? cur.cause : undefined;
  }
  return false;
}

/** The fields of an error's cause: `error_cause` (its text) and `error_cause_type`. Empty for no cause. */
export function causeFields(cause: unknown): Readonly<Record<string, string>> {
  if (cause === undefined || cause === null) return {};
  return { [ErrorKey.cause]: errorText(cause), [ErrorKey.causeType]: errorType(cause) };
}

/**
 * The fields that describe `err` on a log line: `error` (the whole text), `error_type`, and the fields the
 * error offers itself (`logFields()`; a `ServiceError`'s `code`, `kind` and `origin` become `error_code`,
 * `error_kind` and `error_origin`). An offered `error` or `error_type` is ignored. Empty for no error.
 * The message for the caller and the details are not repeated here.
 */
export function errorFields(err: unknown): Readonly<Record<string, string>> {
  if (err === undefined || err === null) return {};
  const out: Record<string, string> = { [ErrorKey.error]: errorText(err), [ErrorKey.type]: errorType(err) };
  const f = fielderOf(err);
  if (f !== undefined) {
    for (const [k, v] of Object.entries(f.logFields())) {
      if (k !== "" && k !== ErrorKey.error && k !== ErrorKey.type && typeof v === "string") out[k] = v;
    }
  }
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (isObject(cur) && typeof cur["code"] === "string" && typeof cur["httpStatus"] === "number") {
      // a ServiceError
      out[ErrorKey.code] ??= cur["code"];
      if (typeof cur["kind"] === "string") out[ErrorKey.kind] ??= cur["kind"];
      break;
    }
    cur = cur instanceof Error ? cur.cause : undefined;
  }
  const origin = originOf(err);
  if (origin !== "") out[ErrorKey.origin] ??= origin;
  return out;
}
