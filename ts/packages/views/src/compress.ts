import { brotliCompressSync, constants, createBrotliCompress, createGzip, gzipSync, type Gzip, type BrotliCompress } from "node:zlib";
import type { HttpMiddleware, HttpRequestState } from "@seroni/http";

// Compression (server-rendered UI contract section 12): off by default. Brotli or gzip chosen from
// Accept-Encoding (brotli on a tie), only for HTML, event streams, CSS, JavaScript and SVG, never over an answer
// that already has a Content-Encoding, the encoder flushed after every chunk so each event reaches the browser,
// and an ETag suffixed per coding (-br, -gz).

export type Coding = "br" | "gzip";

/** The coding an `Accept-Encoding` header allows, brotli preferred on a tie; `""` for none (identity). */
export function negotiate(acceptEncoding: string): Coding | "" {
  let qBr = -1;
  let qGz = -1;
  let qAny = -1;
  for (const part of acceptEncoding.split(",")) {
    const [rawName = "", ...params] = part.trim().split(";");
    const name = rawName.trim().toLowerCase();
    let q = 1;
    const param = params.join(";").trim();
    const eq = param.indexOf("=");
    if (eq >= 0 && param.slice(0, eq).trim().toLowerCase() === "q") {
      const v = param.slice(eq + 1).trim();
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(v)) continue;
      q = Number(v);
    }
    if (name === "br") qBr = q;
    else if (name === "gzip" || name === "x-gzip") qGz = q;
    else if (name === "*") qAny = q;
  }
  if (qBr < 0) qBr = qAny;
  if (qGz < 0) qGz = qAny;
  if (qBr > 0 && qBr >= qGz) return "br";
  if (qGz > 0) return "gzip";
  return "";
}

function mediaType(contentType: string | null): string {
  return (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

const STREAMED = new Set(["text/html", "text/event-stream", "text/css", "text/javascript", "image/svg+xml"]);

/** Whether a static file of this type is compressed by the assets handler: CSS, JavaScript and SVG. */
export function compressible(contentType: string): boolean {
  const t = mediaType(contentType);
  return t === "text/css" || t === "text/javascript" || t === "image/svg+xml";
}

/** Adds `Vary: Accept-Encoding` unless the headers already vary on it (or on `*`). */
export function addVary(h: Headers): void {
  for (const f of (h.get("Vary") ?? "").split(",")) {
    const t = f.trim();
    if (t === "*" || t.toLowerCase() === "accept-encoding") return;
  }
  h.append("Vary", "Accept-Encoding");
}

const suffix = (coding: Coding): string => (coding === "br" ? "-br" : "-gz");

function variant(etag: string, sfx: string): string {
  if (etag.endsWith('"')) {
    const tag = etag.slice(0, -1);
    if ((tag.startsWith('"') || tag.startsWith('W/"')) && tag.length > 1) return `${tag}${sfx}"`;
  }
  return etag;
}

/** The ETag of a coding's variant: `"abc"` becomes `"abc-br"` or `"abc-gz"`. */
export function variantTag(etag: string, coding: Coding): string {
  return variant(etag, suffix(coding));
}

/** A file compressed once, as the assets handler keeps it: Brotli 9 or gzip 9. */
export function encode(coding: Coding, body: Uint8Array): Uint8Array {
  const out =
    coding === "br"
      ? brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: body.byteLength } })
      : gzipSync(body, { level: 9 });
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Removes a coding's suffix from the tags of an `If-None-Match` header; `stripped` tells whether one had it. */
function stripVariant(header: string, sfx: string): { readonly header: string; readonly stripped: boolean } {
  let stripped = false;
  const parts = header.split(",").map((part) => {
    const t = part.trim();
    const end = `${sfx}"`;
    if (t.endsWith(end)) {
      const tag = t.slice(0, -end.length);
      if (tag.startsWith('"') || tag.startsWith('W/"')) {
        stripped = true;
        return `${tag}"`;
      }
    }
    return part;
  });
  return { header: parts.join(","), stripped };
}

/** A stream through the coding's encoder, flushed after every chunk (Brotli 5, gzip 6: per answer, not kept). */
function encoderStream(coding: Coding): TransformStream<Uint8Array, Uint8Array> {
  let z: BrotliCompress | Gzip;
  let push: (chunk: Uint8Array) => void = () => undefined;
  return new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      z = coding === "br" ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }) : createGzip({ level: 6 });
      push = (d) => controller.enqueue(new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
      z.on("data", (d: Buffer) => push(d));
    },
    transform(chunk) {
      return new Promise<void>((resolve, reject) => {
        z.write(chunk, (e) => {
          if (e) reject(e);
        });
        z.flush(coding === "br" ? constants.BROTLI_OPERATION_FLUSH : constants.Z_SYNC_FLUSH, () => resolve());
      });
    },
    flush() {
      return new Promise<void>((resolve, reject) => {
        z.once("end", () => resolve());
        z.once("error", reject);
        z.end();
      });
    },
  });
}

/**
 * The compression middleware: answers of the streamed types are compressed with the negotiated coding, and the
 * answers it could have compressed carry `Vary: Accept-Encoding`. An `If-None-Match` naming a coding's variant
 * tag is matched against the plain tag by the handler, and a `304` then carries the variant tag. An answer that
 * already has a `Content-Encoding` (the assets handler's own) passes through.
 */
export function compression(): HttpMiddleware {
  return async (state: HttpRequestState, next) => {
    const req = state.request;
    const coding = negotiate(req.headers.get("Accept-Encoding") ?? "");
    let matchedVariant = false;
    const inm = req.headers.get("If-None-Match");
    if (coding !== "" && inm !== null) {
      const s = stripVariant(inm, suffix(coding));
      if (s.stripped) {
        matchedVariant = true;
        const headers = new Headers(req.headers);
        headers.set("If-None-Match", s.header);
        // The state is shared with the outer middleware (they read what the router sets on it after `next`), so
        // the request is replaced in it rather than in a copy; the caller's Request object is not changed.
        (state as { request: Request }).request = new Request(req, { headers });
      }
    }
    const res = await next(state);
    const h = new Headers(res.headers);
    const answer = (body: ReadableStream<Uint8Array> | null): Response => new Response(body, { status: res.status, statusText: res.statusText, headers: h });
    if (res.status === 304 && matchedVariant && coding !== "" && h.get("ETag") !== null) {
      h.set("ETag", variantTag(h.get("ETag") as string, coding));
      addVary(h);
      return answer(null);
    }
    if (!STREAMED.has(mediaType(h.get("Content-Type"))) || h.get("Content-Encoding") !== null) return res;
    addVary(h);
    if (coding === "" || res.status === 204 || res.status === 304) return answer(res.body);
    const etag = h.get("ETag");
    if (etag !== null) h.set("ETag", variantTag(etag, coding));
    h.set("Content-Encoding", coding);
    h.delete("Content-Length");
    return answer(res.body === null ? null : res.body.pipeThrough(encoderStream(coding)));
  };
}
