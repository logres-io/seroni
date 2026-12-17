import {
  err,
  ok,
  parseJsonNoDuplicateKeys,
  serviceError,
  type Result,
  type ServiceError,
} from "@seroni/core";
import { problem, validationError, type AppHandler } from "./types.ts";

/** `http.max-body-bytes` when nothing is set. */
export const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;

const TOO_LARGE = "request body is too large";

/** `413 PAYLOAD_TOO_LARGE`, the one answer for a body over its limit. */
export function bodyTooLarge(): ServiceError {
  return serviceError(413, "PAYLOAD_TOO_LARGE", TOO_LARGE);
}

/** What reading a limited request body fails with past its limit, so a handler that reads the body itself is a 413 too. */
export class BodyTooLargeError extends Error implements ServiceError {
  readonly httpStatus = 413;
  readonly code = "PAYLOAD_TOO_LARGE";
  readonly details: Readonly<Record<string, string>> = {};

  constructor() {
    super(TOO_LARGE);
    this.name = "BodyTooLargeError";
  }
}

/** The length the request declared; undefined when it declared none, or no number. */
export function declaredLength(request: { readonly headers: { get(name: string): string | null } }): number | undefined {
  const raw = request.headers.get("Content-Length");
  return raw !== null && /^\s*\d+\s*$/.test(raw) ? Number(raw) : undefined;
}

/**
 * Bounds a body whose length was not declared: past `limit()` bytes the read fails with
 * `BodyTooLargeError`. A declared length is checked before the handler, and the server reads no more than it.
 */
export function limitUndeclaredBody(request: Request, limit: () => number): Request {
  if (request.body === null || declaredLength(request) !== undefined) return request;
  let total = 0;
  const reader = request.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > limit()) {
          // not cancelled: the server reads on for a moment, so the client gets its answer before the connection closes
          reader.releaseLock();
          controller.error(new BodyTooLargeError());
          return;
        }
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  // the signal is named, for a server may have given the request its own
  return new Request(request, { body, duplex: "half", signal: request.signal } as RequestInit);
}

/** A handler that is not a compiled application, with one limit on its request bodies: `ListenOptions.maxBodyBytes`. */
export function limitRequestBodies(handler: AppHandler, limit: number): AppHandler {
  const refused = (): Response => problem(bodyTooLarge(), { "X-Content-Type-Options": "nosniff" });
  return async (request, info) => {
    if ((declaredLength(request) ?? 0) > limit) return refused();
    try {
      return await handler(limitUndeclaredBody(request, () => limit), info);
    } catch (e) {
      if (e instanceof BodyTooLargeError) return refused();
      throw e;
    }
  };
}

/** What `readBody` reads of a request (a clone's type is not the global one on every runtime). */
export interface BodySource {
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | null;
  readonly signal: AbortSignal;
}

/** Reads the whole body, up to `limit` bytes: 413 over it, 400 when it cannot be read. It throws when the client went away. */
export async function readBody(request: BodySource, limit: number): Promise<Result<Uint8Array, ServiceError>> {
  const declared = declaredLength(request);
  if (declared !== undefined && declared > limit) return err(bodyTooLarge());
  if (request.body === null) return ok(new Uint8Array(0));
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        // not awaited: the cancel of one branch of a tee settles only when the other is cancelled too
        void reader.cancel().catch(() => undefined);
        return err(bodyTooLarge());
      }
      chunks.push(value);
    }
  } catch (e: unknown) {
    if (e instanceof BodyTooLargeError) return err(bodyTooLarge());
    if (request.signal.aborted) throw e;
    return err(serviceError(400, "VALIDATION", "the request body could not be read"));
  }
  if (chunks.length === 1) return ok(chunks[0] ?? new Uint8Array(0));
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return ok(out);
}

/** True for `application/json`, with or without parameters, in any letter case. */
export function isJsonContentType(contentType: string | null): boolean {
  return (contentType?.split(";")[0] ?? "").trim().toLowerCase() === "application/json";
}

/** Decodes JSON strictly (http contract section 7): one `INVALID_JSON` detail, which never repeats the text. */
export function decodeJson(bytes: Uint8Array): Result<unknown, ServiceError> {
  const invalid = (why: string): Result<never, ServiceError> => err(validationError({ body: `INVALID_JSON: ${why}` }));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return invalid("malformed JSON");
  }
  const parsed = parseJsonNoDuplicateKeys(text);
  if (parsed.ok) return parsed;
  return invalid(/unexpected end|unterminated/.test(parsed.error) ? "unexpected end of input" : "malformed JSON");
}

/** A JSON request body: 415 for another content type, then as `readBody`, then 400 for text that is not JSON. */
export async function readJsonBody(request: Request, limit: number): Promise<Result<unknown, ServiceError>> {
  if (!isJsonContentType(request.headers.get("Content-Type"))) {
    return err(serviceError(415, "UNSUPPORTED_MEDIA_TYPE", "content type must be application/json"));
  }
  const bytes = await readBody(request, limit);
  return bytes.ok ? decodeJson(bytes.value) : bytes;
}
