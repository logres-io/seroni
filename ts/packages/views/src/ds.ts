import { err, ok, type Result } from "@seroni/core";
import { escapeHtml } from "./html.ts";
import { isLocalPath, validId } from "./markup.ts";

// The Datastar 1.0 wire (http contract section 10; server-rendered UI contract sections 5 and 6): the request
// header, the client's signals, and the events of a text/event-stream answer.

/** The header Datastar sends with every request it makes. */
export const DATASTAR_REQUEST_HEADER = "Datastar-Request";
/** The largest signals body read: a larger one is refused 413. */
export const MAX_SIGNAL_BYTES = 1 << 20;
/** Datastar's default reconnect wait; a `retry:` line is written only for another value. */
export const DEFAULT_RETRY_MS = 1000;

/** Whether the request was made by Datastar (`Datastar-Request: true`, the value in any case). */
export function isDatastar(req: Request): boolean {
  return (req.headers.get(DATASTAR_REQUEST_HEADER) ?? "").toLowerCase() === "true";
}

/** How a patch of elements is applied. */
export const PatchMode = {
  OUTER: "outer",
  INNER: "inner",
  REPLACE: "replace",
  PREPEND: "prepend",
  APPEND: "append",
  BEFORE: "before",
  AFTER: "after",
  REMOVE: "remove",
} as const;
export type PatchMode = (typeof PatchMode)[keyof typeof PatchMode];

export type PatchNamespace = "html" | "svg" | "mathml";

/** Options of every event. */
export interface EventOptions {
  readonly eventId?: string;
  /** The reconnect wait in milliseconds; written only when it is not the default 1000. */
  readonly retryMs?: number;
}

export interface PatchOptions extends EventOptions {
  readonly selector?: string;
  /** Default `outer` (morph by id). */
  readonly mode?: PatchMode;
  readonly useViewTransition?: boolean;
  readonly namespace?: PatchNamespace;
}

export interface SignalsOptions extends EventOptions {
  readonly onlyIfMissing?: boolean;
}

/** A patch the wire cannot carry: a programming error, thrown before anything is written. */
export class DatastarError extends Error {
  override readonly name = "DatastarError";
}

function begin(event: string, o: EventOptions): string {
  let s = `event: ${event}\n`;
  if (o.eventId !== undefined && o.eventId !== "") {
    singleLine("event id", o.eventId);
    s += `id: ${o.eventId}\n`;
  }
  if (o.retryMs !== undefined) {
    if (!Number.isInteger(o.retryMs) || o.retryMs < 0) throw new DatastarError("ds: retry must be a whole number of milliseconds, not negative");
    if (o.retryMs !== DEFAULT_RETRY_MS) s += `retry: ${o.retryMs}\n`;
  }
  return s;
}

function singleLine(what: string, v: string): void {
  if (/[\r\n]/.test(v)) throw new DatastarError(`ds: ${what} must not contain a line break`);
}

function lines(field: string, text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => `data: ${field} ${l}\n`)
    .join("");
}

const MODES: readonly string[] = Object.values(PatchMode);

/** The bytes of one `datastar-patch-elements` event, ending with its blank line. */
export function patchElementsEvent(elements: string, opts: PatchOptions = {}): string {
  const mode = opts.mode ?? PatchMode.OUTER;
  const namespace = opts.namespace ?? "html";
  if (!MODES.includes(mode)) throw new DatastarError(`ds: unknown patch mode ${JSON.stringify(mode)}`);
  const remove = mode === PatchMode.REMOVE;
  const blank = elements.trim() === "";
  const selector = opts.selector ?? "";
  if (selector !== "" && selector.trim() === "") throw new DatastarError("ds: selector must not be blank");
  if (remove && selector === "" && blank) throw new DatastarError("ds: removing needs a selector or the elements to remove");
  if (!remove && blank) throw new DatastarError("ds: elements must not be blank");
  if (namespace !== "html" && namespace !== "svg" && namespace !== "mathml") throw new DatastarError(`ds: unknown namespace ${JSON.stringify(namespace)}`);
  let s = begin("datastar-patch-elements", opts);
  if (selector !== "") {
    singleLine("selector", selector);
    s += `data: selector ${selector}\n`;
  }
  if (mode !== PatchMode.OUTER) s += `data: mode ${mode}\n`;
  if (opts.useViewTransition === true) s += "data: useViewTransition true\n";
  if (namespace !== "html") s += `data: namespace ${namespace}\n`;
  if (!blank) s += lines("elements", elements);
  return `${s}\n`;
}

/** The bytes of one `datastar-patch-signals` event from signals already written as JSON. */
export function patchSignalsJsonEvent(json: string, opts: SignalsOptions = {}): string {
  try {
    JSON.parse(json);
  } catch {
    throw new DatastarError("ds: signals must be valid JSON");
  }
  let s = begin("datastar-patch-signals", opts);
  if (opts.onlyIfMissing === true) s += "data: onlyIfMissing true\n";
  return `${s}${lines("signals", json)}\n`;
}

/** The bytes of one `datastar-patch-signals` event. */
export function patchSignalsEvent(signals: unknown, opts: SignalsOptions = {}): string {
  if (JSON.stringify(signals) === undefined) throw new DatastarError("ds: signals must be JSON");
  return patchSignalsJsonEvent(htmlSafeJson(signals), opts);
}

/** A self-removing element that runs one expression on arrival, appended to `body`: never a `<script>`. */
function runElement(expr: string): string {
  return patchElementsEvent(`<span hidden data-init="${escapeHtml(expr).replaceAll("&#34;", "&quot;")}"></span>`, {
    selector: "body",
    mode: PatchMode.APPEND,
  });
}

function localTarget(path: string): string {
  if (!isLocalPath(path)) throw new DatastarError("ds: target must be a local path");
  return htmlSafeJson(path);
}

/** JSON as Go's encoder writes it: `<`, `>`, `&`, U+2028 and U+2029 as `\u` escapes. */
export function htmlSafeJson(v: unknown): string {
  return (JSON.stringify(v) ?? "").replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** Navigates to a local path (contract section 6 rule 3). */
export function redirectEvent(path: string): string {
  return runElement(`window.location.assign(${localTarget(path)})`);
}

/** Replaces the address bar's URL with a local path, without navigating. */
export function replaceUrlEvent(path: string): string {
  return runElement(`history.replaceState(history.state, '', ${localTarget(path)}); el.remove()`);
}

/** Focuses an element after the patch. */
export function focusEvent(elementId: string): string {
  if (!validId(elementId)) throw new DatastarError("ds: id must match [A-Za-z][A-Za-z0-9_-]*");
  return runElement(`requestAnimationFrame(() => document.getElementById('${elementId}')?.focus()); el.remove()`);
}

/** Closes a dialog. */
export function closeDialogEvent(elementId: string): string {
  if (!validId(elementId)) throw new DatastarError("ds: id must match [A-Za-z][A-Za-z0-9_-]*");
  return runElement(`document.getElementById('${elementId}').close(); el.remove()`);
}

/** A comment line that keeps the connection open. */
export const PING_EVENT = ": ping\n\n";

/** Why the signals could not be read: 400, or 413 for a body above 1 MiB. */
export interface SignalsError {
  readonly status: 400 | 413;
  readonly message: string;
}

/**
 * The client's signals (http contract section 10): for GET, HEAD and DELETE the JSON in the `datastar` query
 * parameter, otherwise the JSON body. Absent, `null` or invalid is 400; a body above 1 MiB is 413.
 */
export async function readSignals(req: Request): Promise<Result<unknown, SignalsError>> {
  let raw: string;
  if (req.method === "GET" || req.method === "HEAD" || req.method === "DELETE") {
    const q = new URL(req.url).searchParams.get("datastar");
    if (q === null || q === "") return err({ status: 400, message: "the datastar query parameter is required" });
    raw = q;
  } else {
    const declared = Number(req.headers.get("Content-Length") ?? "0");
    if (declared > MAX_SIGNAL_BYTES) return err({ status: 413, message: "signals are larger than 1 MiB" });
    if (req.body === null) return err({ status: 400, message: "signals are required" });
    const reader = req.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_SIGNAL_BYTES) {
        await reader.cancel().catch(() => undefined);
        return err({ status: 413, message: "signals are larger than 1 MiB" });
      }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.byteLength;
    }
    raw = new TextDecoder().decode(all);
  }
  const t = raw.trim();
  if (t === "" || t === "null") return err({ status: 400, message: "signals are required" });
  try {
    return ok(JSON.parse(t) as unknown);
  } catch {
    return err({ status: 400, message: "signals are not valid JSON" });
  }
}

/** The headers of a Datastar answer: always 200; `no-store` kept when the answer carries a credential shown once. */
export function datastarHeaders(noStore = false): Headers {
  return new Headers({ "Content-Type": "text/event-stream", "Cache-Control": noStore ? "no-store" : "no-cache" });
}

/** Where a Datastar answer's events are written. */
export interface DatastarSink {
  /** Aborted when the client went away (or the live stream ended). */
  readonly signal: AbortSignal;
  /** Writes one event's bytes, as the `*Event` functions build them. */
  write(event: string): void;
}

/** A client that left: writing to its stream is pointless. */
export class ClientGone extends Error {
  override readonly name = "ClientGone";
}

/**
 * A Datastar answer whose events are all written before it is sent (the usual patch answer): `fn` runs to the
 * end first, so a refusal while rendering fails the request with nothing sent.
 */
export async function datastarAnswer(req: Request, fn: (sink: DatastarSink) => void | Promise<void>, noStore = false): Promise<Response> {
  const events: string[] = [];
  await fn({
    signal: req.signal,
    write: (event) => {
      if (req.signal.aborted) throw new ClientGone("ds: client gone");
      events.push(event);
    },
  });
  return new Response(events.join(""), { status: 200, headers: datastarHeaders(noStore) });
}

/**
 * A Datastar answer sent at once and written to while `fn` runs (a live stream). The stream ends when `fn` ends
 * or the client goes away; a write after that throws {@link ClientGone}. When `fn` throws anything else, `onError`
 * is told and the body fails with it after the events written so far: the application logs it, and the server
 * cuts the connection off (http contract section 8).
 */
export function datastarLive(
  req: Request,
  fn: (sink: DatastarSink) => void | Promise<void>,
  opts: { readonly noStore?: boolean; readonly onError?: (e: unknown) => void } = {},
): Response {
  const stop = new AbortController();
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let failure: { readonly error: unknown } | undefined;
  const end = (): void => {
    if (stop.signal.aborted) return;
    stop.abort();
    try {
      // an error discards what is queued, so events the client has not read yet go first (`pull`)
      if (failure === undefined) controller?.close();
      else if (controller?.desiredSize === 1) controller.error(failure.error);
    } catch {
      // already closed or cancelled
    }
  };
  if (req.signal.aborted) end();
  else req.signal.addEventListener("abort", end, { once: true });
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      void (async () => {
        try {
          await fn({
            signal: stop.signal,
            write: (event) => {
              if (stop.signal.aborted) throw new ClientGone("ds: client gone");
              c.enqueue(encoder.encode(event));
            },
          });
        } catch (e) {
          if (!(e instanceof ClientGone)) {
            failure = { error: e };
            opts.onError?.(e);
          }
        } finally {
          req.signal.removeEventListener("abort", end);
          end();
        }
      })();
    },
    pull(c) {
      if (failure !== undefined) c.error(failure.error);
    },
    cancel() {
      end();
    },
  });
  return new Response(body, { status: 200, headers: datastarHeaders(opts.noStore === true) });
}
