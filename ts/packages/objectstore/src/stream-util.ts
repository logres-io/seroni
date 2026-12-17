import { createHash, randomBytes } from "node:crypto";
import { err, ok, type Result } from "@seroni/core";
import {
  invalidArgumentError,
  storeFailureError,
  type ObjectStoreError,
} from "./errors.ts";
import type { ByteRange, ByteStreamInput, ListEntry, ListPage } from "./types.ts";
import { checkStreamSize } from "./validation.ts";

/**
 * Generates a 128-bit random upload id in lowercase hex (32 chars),
 * matching Go/Java/Rust folder and memory drivers.
 */
export function newUploadId(): string {
  return randomBytes(16).toString("hex");
}

const UPLOAD_ID_RE = /^[0-9a-f]{32}$/;

/** Checks whether `id` has the exact 32-hex-char shape produced by `newUploadId()`. */
export function isUploadId(id: string): boolean {
  return UPLOAD_ID_RE.test(id);
}

/**
 * Computes the part ETag used by the memory and folder drivers:
 * first 32 hex chars of SHA-256 wrapped in double quotes (contract section 16.1).
 */
export function partTagFromDigestHex(sha256Hex: string): string {
  return `"${sha256Hex.slice(0, 32)}"`;
}

/** Computes a quoted ETag for whole bytes (first 32 hex chars of SHA-256). */
export function objectETag(data: Uint8Array): string {
  const hex = createHash("sha256").update(data).digest("hex");
  return partTagFromDigestHex(hex);
}

/** Creates a `ReadableStream<Uint8Array>` from a single byte buffer. */
export function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.close();
        return;
      }
      sent = true;
      if (bytes.byteLength > 0) {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
}

/** Normalizes any `ByteStreamInput` into an `AsyncIterable<Uint8Array>`. */
export async function* toAsyncBytes(input: ByteStreamInput): AsyncGenerator<Uint8Array> {
  if (input instanceof Uint8Array) {
    if (input.byteLength > 0) {
      yield input;
    }
    return;
  }
  if (typeof (input as ReadableStream<Uint8Array>).getReader === "function") {
    const reader = (input as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          yield value;
        }
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  for await (const chunk of input as AsyncIterable<Uint8Array>) {
    if (chunk && chunk.byteLength > 0) {
      yield chunk;
    }
  }
}

/** Concatenates chunks into a single `Uint8Array` of length `total`. */
export function concatChunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (total === 0) return new Uint8Array(0);
  if (chunks.length === 1) {
    const only = chunks[0]!;
    return only.byteLength === total ? new Uint8Array(only) : only.slice(0, total);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Reads `input` into memory enforcing `statedSize` (when > 0) and `limit`.
 * Also computes SHA-256 hex digest if `hash` is true.
 */
export async function readStreamExact(
  storeName: string,
  key: string,
  input: ByteStreamInput,
  statedSize: number,
  limit: number,
  computeHash = false,
): Promise<Result<{ readonly bytes: Uint8Array; readonly sha256Hex?: string }, ObjectStoreError>> {
  let effectiveLimit = limit;
  if (statedSize > 0) {
    const sizeCheck = checkStreamSize(statedSize, limit);
    if (!sizeCheck.ok) return sizeCheck;
    effectiveLimit = statedSize;
  }

  const chunks: Uint8Array[] = [];
  const hasher = computeHash ? createHash("sha256") : undefined;
  let total = 0;

  try {
    for await (const chunk of toAsyncBytes(input)) {
      total += chunk.byteLength;
      if (total > effectiveLimit) {
        if (statedSize > 0) {
          return err(
            invalidArgumentError(`the content is longer than the ${statedSize} bytes stated`),
          );
        }
        return err(
          invalidArgumentError(
            `content is ${total} bytes, over the store's stream limit of ${limit}`,
          ),
        );
      }
      chunks.push(chunk);
      hasher?.update(chunk);
    }
  } catch (e: unknown) {
    return err(
      storeFailureError(
        storeName,
        `object store '${storeName}': cannot write '${key}': ${e instanceof Error ? e.message : String(e)}`,
        { key, cause: e },
      ),
    );
  }

  if (statedSize > 0 && total < statedSize) {
    return err(
      invalidArgumentError(`the content is ${total} bytes, not the ${statedSize} stated`),
    );
  }

  const bytes = concatChunks(chunks, total);
  return ok({
    bytes,
    ...(hasher !== undefined ? { sha256Hex: hasher.digest("hex") } : {}),
  });
}

/**
 * Resolves a `ByteRange` against a known total size.
 * Returns `{ start, end }` (inclusive) or `invalid-argument` if invalid/out of bounds.
 */
export function resolveByteRange(
  range: ByteRange,
  totalSize: number,
): Result<{ readonly start: number; readonly end: number }, ObjectStoreError> {
  if (!Number.isInteger(range.start) || range.start < 0) {
    return err(invalidArgumentError(`range start must be a non-negative integer, was ${range.start}`));
  }
  if (range.end !== undefined && (!Number.isInteger(range.end) || range.end < range.start)) {
    return err(invalidArgumentError(`range end must be an integer >= start`));
  }
  if (totalSize === 0) {
    if (range.start === 0 && (range.end === undefined || range.end === 0)) {
      return ok({ start: 0, end: -1 });
    }
    return err(invalidArgumentError(`range start ${range.start} exceeds object size 0`));
  }
  if (range.start >= totalSize) {
    return err(invalidArgumentError(`range start ${range.start} exceeds object size ${totalSize}`));
  }
  const end = range.end !== undefined ? Math.min(range.end, totalSize - 1) : totalSize - 1;
  return ok({ start: range.start, end });
}

/**
 * Sorts listing entries by key ascending in ASCII byte order and slices to `limit`.
 */
export function pageOfEntries(entries: ListEntry[], limit: number): ListPage {
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  if (entries.length > limit) {
    const sliced = entries.slice(0, limit);
    return {
      entries: sliced,
      next: sliced[limit - 1]!.key,
    };
  }
  return {
    entries,
    next: "",
  };
}
