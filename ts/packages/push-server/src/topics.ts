import { Buffer } from "node:buffer";
import { err, ok, type Result } from "@seroni/core";

/** The limits of push contract section 1. */
export const MAX_TOPIC_LENGTH = 255;
export const MAX_TYPE_LENGTH = 100;
export const MAX_DATA_BYTES = 65536;
export const DEFAULT_MAX_DATA_BYTES = 16384;

/** The reasons a push is refused (the codes of `conformance/push/topics.json`). */
export const InvalidPushReason = {
  TOPIC_INVALID: "TOPIC_INVALID",
  TYPE_INVALID: "TYPE_INVALID",
  TYPE_RESERVED: "TYPE_RESERVED",
  DATA_INVALID: "DATA_INVALID",
  DATA_NOT_OBJECT: "DATA_NOT_OBJECT",
  DATA_TOO_LARGE: "DATA_TOO_LARGE",
  /** Only the platform driver's outbox row has these (`conformance/outbox/outbox-push.json`). */
  PUSH_ID_INVALID: "PUSH_ID_INVALID",
  CLIENT_INVALID: "CLIENT_INVALID",
  OPTION_UNSUPPORTED: "OPTION_UNSUPPORTED",
} as const;
export type InvalidPushReason = (typeof InvalidPushReason)[keyof typeof InvalidPushReason];

/** A refused topic, type or data. `message` is for the log; it never holds the data. */
export interface InvalidPush {
  readonly kind: "invalid-push";
  readonly reason: InvalidPushReason;
  readonly message: string;
}

export function invalidPush(reason: InvalidPushReason, message: string): InvalidPush {
  return { kind: "invalid-push", reason, message };
}

const APPLICATION_RE = /^[a-z][a-z0-9-]*$/;
const SEGMENT_RE = /^[0-9A-Za-z_.-]+$/;

/** An application code: `[a-z][a-z0-9-]*`. */
export function isApplication(s: string): boolean {
  return APPLICATION_RE.test(s);
}

/** A topic segment after the first: `[0-9A-Za-z_.-]+`. */
export function isSegment(s: string): boolean {
  return SEGMENT_RE.test(s);
}

/** `{application}:{segment}(:{segment})*`, at least two segments, at most 255 characters. */
export function checkTopic(topic: string): Result<void, InvalidPush> {
  if (topic.length > MAX_TOPIC_LENGTH) {
    return err(invalidPush("TOPIC_INVALID", `a topic is at most ${MAX_TOPIC_LENGTH} characters`));
  }
  const segs = topic.split(":");
  const first = segs[0] ?? "";
  if (segs.length < 2 || !isApplication(first)) {
    return err(invalidPush("TOPIC_INVALID", "a topic is {application}:{segment}(:{segment})*"));
  }
  for (const s of segs.slice(1)) {
    if (!isSegment(s)) {
      return err(invalidPush("TOPIC_INVALID", "a topic segment is [0-9A-Za-z_.-]+"));
    }
  }
  return ok(undefined);
}

/** `[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*`, at most 100 characters, not reserved. */
export function checkType(type: string): Result<void, InvalidPush> {
  if (type.length > MAX_TYPE_LENGTH) {
    return err(invalidPush("TYPE_INVALID", `a type is at most ${MAX_TYPE_LENGTH} characters`));
  }
  for (const part of type.split(".")) {
    if (!isApplication(part)) {
      return err(invalidPush("TYPE_INVALID", "a type is [a-z][a-z0-9-]*(.[a-z][a-z0-9-]*)*"));
    }
  }
  if (type === "reset" || type === "auth-expired" || type === "subscribed" || type.startsWith("fw.")) {
    return err(invalidPush("TYPE_RESERVED", `the type '${type}' is reserved`));
  }
  return ok(undefined);
}

/** Removes the whitespace between tokens of JSON text that already parsed. */
function minifyJson(text: string): string {
  let out = "";
  let start = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
      out += text.slice(start, i);
      start = i + 1;
    }
  }
  return out + text.slice(start);
}

/** JSON text of an object as stored: compact, at most `limit` bytes of UTF-8. */
export function encodeDataText(text: string, limit: number): Result<string, InvalidPush> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return err(invalidPush("DATA_INVALID", "the data is not valid JSON"));
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return err(invalidPush("DATA_NOT_OBJECT", "the data is not a JSON object"));
  }
  const compact = minifyJson(text);
  const bytes = Buffer.byteLength(compact, "utf8");
  if (bytes > limit) {
    return err(invalidPush("DATA_TOO_LARGE", `the data is ${bytes} bytes, more than ${limit}`));
  }
  return ok(compact);
}

/** Data given as a value: it is marshalled with `JSON.stringify` and must come out as an object. */
export function encodeData(data: unknown, limit: number): Result<string, InvalidPush> {
  let text: string | undefined;
  try {
    text = JSON.stringify(data);
  } catch {
    return err(invalidPush("DATA_INVALID", "the data does not marshal to JSON"));
  }
  if (text === undefined) return err(invalidPush("DATA_INVALID", "the data does not marshal to JSON"));
  return encodeDataText(text, limit);
}

/** A checked push: topic, type and the data as compact JSON text. */
export interface Push {
  readonly topic: string;
  readonly type: string;
  /** Compact JSON text of an object. */
  readonly data: string;
}

/**
 * Checks and returns a push (push contract section 1). `data` is marshalled with `JSON.stringify`
 * (a string is a JSON string, so refused: use {@link pushOfJson} for JSON text). The size limit of
 * `push.max-data-bytes` is checked when the push is written; this checks the hard 64 KiB one.
 */
export function pushOf(topic: string, type: string, data: unknown): Result<Push, InvalidPush> {
  return build(topic, type, encodeData(data, MAX_DATA_BYTES));
}

/** {@link pushOf} for data that is already JSON text of an object. */
export function pushOfJson(topic: string, type: string, json: string): Result<Push, InvalidPush> {
  return build(topic, type, encodeDataText(json, MAX_DATA_BYTES));
}

function build(topic: string, type: string, data: Result<string, InvalidPush>): Result<Push, InvalidPush> {
  const t = checkTopic(topic);
  if (!t.ok) return t;
  const y = checkType(type);
  if (!y.ok) return y;
  if (!data.ok) return data;
  return ok(Object.freeze({ topic, type, data: data.value }));
}

/** Refuses data over `limit` bytes (`push.max-data-bytes`, or an application's own). */
export function checkPushSize(push: Push, limit: number): Result<void, InvalidPush> {
  const bytes = Buffer.byteLength(push.data, "utf8");
  return bytes > limit
    ? err(invalidPush("DATA_TOO_LARGE", `the data is ${bytes} bytes, more than ${limit}`))
    : ok(undefined);
}
