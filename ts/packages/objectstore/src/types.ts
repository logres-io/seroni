import type { Boot, Instant, Result } from "@seroni/core";
import type { ObjectStoreError } from "./errors.ts";

/** A stored value with its media type and optional ETag. */
export interface StoredObject {
  readonly content: Uint8Array;
  readonly contentType: string;
  readonly etag?: string;
}

/** Metadata of a stored value returned by `head`. */
export interface ObjectMetadata {
  readonly size: number;
  readonly contentType: string;
  readonly etag?: string;
  readonly lastModified?: Instant;
}

const REDACTED_SIGNED_URL = "[signed url]";

/**
 * A signed URL giving temporary access to one key with one HTTP method.
 * Treats the URL as a credential: `toString()`, `toJSON()`, and `util.inspect`
 * all emit `"[signed url]"` so signed URLs never leak into logs (contract section 17.5).
 */
export class SignedUrl {
  readonly method: "GET" | "PUT";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: Instant;

  constructor(opts: {
    readonly method: "GET" | "PUT";
    readonly url: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly expiresAt: Instant;
  }) {
    this.method = opts.method;
    this.url = opts.url;
    this.headers = Object.freeze({ ...(opts.headers ?? {}) });
    this.expiresAt = opts.expiresAt;
  }

  toString(): string {
    return REDACTED_SIGNED_URL;
  }

  toJSON(): string {
    return REDACTED_SIGNED_URL;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return REDACTED_SIGNED_URL;
  }
}

export interface ReadUrlOptions {
  /** Expiry duration in milliseconds (1s to 7d; default 15m). */
  readonly expiresMs?: number;
  /** Optional download file name (`Content-Disposition: attachment; filename="..."`). */
  readonly downloadAs?: string;
}

export interface WriteUrlOptions {
  /** Content type the client must send and the value is stored with (default `application/octet-stream`). */
  readonly contentType?: string;
  /** Exact number of bytes the client will upload (at least 1, at most `maxStreamBytes`). */
  readonly size: number;
  /** Expiry duration in milliseconds (1s to 7d; default 15m). */
  readonly expiresMs?: number;
}

export interface ByteRange {
  /** Inclusive 0-based start byte offset. */
  readonly start: number;
  /** Optional inclusive 0-based end byte offset. */
  readonly end?: number;
}

export interface OpenStreamOptions {
  /** Optional byte range for partial reads. */
  readonly range?: ByteRange;
}

export interface ObjectStream {
  readonly body: ReadableStream<Uint8Array>;
  /** Size of the streamed payload in bytes, or `-1` when unknown. */
  readonly size: number;
  readonly contentType: string;
  readonly etag?: string;
  close(): Promise<void>;
}

export type ByteStreamInput =
  | ReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>
  | Uint8Array;

export interface WriteStreamOptions {
  /** Content type to store (default `application/octet-stream`). */
  readonly contentType?: string;
  /**
   * Exact number of bytes expected from the stream when known.
   * When omitted or 0, the stream is read to completion up to `maxStreamBytes`.
   */
  readonly size?: number;
}

export interface ListOptions {
  /** Key prefix filter: empty (all keys), or a valid key optionally followed by `/`. */
  readonly prefix?: string;
  /** Exclusive cursor: only keys strictly greater than `after` are returned. */
  readonly after?: string;
  /** Maximum entries per page: 1 to 1,000 (default 1,000). */
  readonly limit?: number;
}

export interface ListEntry {
  readonly key: string;
  readonly size: number;
}

export interface ListPage {
  readonly entries: readonly ListEntry[];
  /** Pass as `after` for the next page; empty string when listing is complete. */
  readonly next: string;
}

export interface Upload {
  readonly key: string;
  readonly id: string;
}

export interface UploadOptions {
  /** Content type to store on completion (default `application/octet-stream`). */
  readonly contentType?: string;
}

export interface PartUrlOptions {
  /** Exact size of this part in bytes (at least 1). */
  readonly size: number;
  /** Expiry duration in milliseconds (1s to 7d; default 15m). */
  readonly expiresMs?: number;
}

export interface Part {
  readonly number: number;
  readonly etag: string;
}

/** Optional capability: signed URLs (contract section 12). */
export interface Presigner {
  presignRead(key: string, opts: { readonly expiresMs: number; readonly downloadAs: string }): Promise<Result<SignedUrl, ObjectStoreError>>;
  presignWrite(
    key: string,
    opts: { readonly contentType: string; readonly size: number; readonly expiresMs: number },
  ): Promise<Result<SignedUrl, ObjectStoreError>>;
}

/** Optional capability: streaming reads and writes (contract section 14). */
export interface Streamer {
  openStream(key: string, opts?: OpenStreamOptions): Promise<Result<ObjectStream | undefined, ObjectStoreError>>;
  writeStream(
    key: string,
    stream: ByteStreamInput,
    opts: { readonly contentType: string; readonly size: number },
  ): Promise<Result<void, ObjectStoreError>>;
}

/** Optional capability: prefix listing with pagination (contract section 15). */
export interface Lister {
  listPage(opts: { readonly prefix: string; readonly after: string; readonly limit: number }): Promise<Result<ListPage, ObjectStoreError>>;
}

/** Optional capability: multipart uploads (contract section 16). */
export interface Multiparter {
  startUpload(key: string, opts: { readonly contentType: string }): Promise<Result<Upload, ObjectStoreError>>;
  presignPart(
    upload: Upload,
    partNumber: number,
    opts: { readonly size: number; readonly expiresMs: number },
  ): Promise<Result<SignedUrl, ObjectStoreError>>;
  writePart(
    upload: Upload,
    partNumber: number,
    stream: ByteStreamInput,
    size: number,
  ): Promise<Result<Part, ObjectStoreError>>;
  completeUpload(upload: Upload, parts: readonly Part[]): Promise<Result<number, ObjectStoreError>>;
  abortUpload(upload: Upload): Promise<Result<void, ObjectStoreError>>;
  abortUploadsBefore(before: Instant): Promise<Result<number, ObjectStoreError>>;
  cleansUploads(): boolean;
}

/**
 * Core object store contract (contract section 1): whole-value put, get, delete.
 * Optional capabilities (signed URLs, streaming, listing, multipart) are exposed via
 * `asPresigner`, `asStreamer`, `asLister`, `asMultiparter`.
 */
export interface ObjectStore {
  readonly name: string;
  put(key: string, content: Uint8Array): Promise<Result<void, ObjectStoreError>>;
  putObject(key: string, content: Uint8Array, contentType?: string): Promise<Result<void, ObjectStoreError>>;
  get(key: string): Promise<Result<Uint8Array | undefined, ObjectStoreError>>;
  getObject(key: string): Promise<Result<StoredObject | undefined, ObjectStoreError>>;
  head?(key: string): Promise<Result<ObjectMetadata | undefined, ObjectStoreError>>;
  delete(key: string): Promise<Result<void, ObjectStoreError>>;
  ping?(): Promise<Result<void, ObjectStoreError>>;
  close?(): Promise<void>;
  asPresigner?(): Presigner | undefined;
  asStreamer?(): Streamer | undefined;
  asLister?(): Lister | undefined;
  asMultiparter?(): Multiparter | undefined;
}

/** Factory creating one named store during application startup. */
export type StoreFactory = (
  boot: Boot,
  name: string,
) => Promise<Result<ObjectStore, string>> | Result<ObjectStore, string>;
