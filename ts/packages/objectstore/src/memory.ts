import {
  err,
  instantToMillis,
  ok,
  systemClock,
  type Clock,
  type Instant,
  type Result,
} from "@seroni/core";
import {
  storeFailureError,
  unsupportedError,
  uploadNotFoundError,
  type ObjectStoreError,
} from "./errors.ts";
import type { RouteSignedStore, UrlSigner } from "./signed-url.ts";
import {
  bytesToReadableStream,
  newUploadId,
  objectETag,
  pageOfEntries,
  partTagFromDigestHex,
  readStreamExact,
  resolveByteRange,
} from "./stream-util.ts";
import type {
  ByteStreamInput,
  ListEntry,
  ListPage,
  Lister,
  Multiparter,
  ObjectMetadata,
  ObjectStore,
  ObjectStream,
  OpenStreamOptions,
  Part,
  Presigner,
  SignedUrl,
  StoreFactory,
  StoredObject,
  Streamer,
  Upload,
} from "./types.ts";
import {
  DEFAULT_MAX_BYTES,
  checkContentType,
  checkKey,
  checkParts,
  checkSize,
  checkStreamSize,
  contentTypeOrDefault,
} from "./validation.ts";

export interface MemoryStoreOptions {
  /** Maximum size of a whole-value put/get (default 64 MiB). */
  readonly maxBytes?: number;
  /** Maximum size of a streamed write, write URL, or multipart upload (default `maxBytes`). */
  readonly maxStreamBytes?: number;
  readonly clock?: Clock;
}

interface MemoryValue {
  readonly content: Uint8Array;
  readonly contentType: string;
  readonly etag: string;
  readonly lastModified: Instant;
}

interface MemoryPart {
  readonly data: Uint8Array;
  readonly etag: string;
}

interface MemoryUpload {
  readonly key: string;
  readonly contentType: string;
  readonly startedAt: Instant;
  readonly parts: Map<number, MemoryPart>;
}

/**
 * In-process object store (contract section 4). Holds all values in memory; for tests and local use.
 */
export class MemoryObjectStore
  implements ObjectStore, Presigner, Streamer, Lister, Multiparter, RouteSignedStore
{
  readonly name: string;
  readonly #maxBytes: number;
  readonly #maxStreamBytes: number;
  #clock: Clock;
  #signer: UrlSigner | undefined;
  readonly #values = new Map<string, MemoryValue>();
  readonly #uploads = new Map<string, MemoryUpload>();

  constructor(name: string, opts: MemoryStoreOptions = {}) {
    this.name = name;
    this.#maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.#maxStreamBytes = opts.maxStreamBytes ?? this.#maxBytes;
    this.#clock = opts.clock ?? systemClock();
  }

  bindClock(clock: Clock): void {
    this.#clock = clock;
  }

  bindSigner(signer: UrlSigner): void {
    this.#signer = signer;
  }

  streamLimit(): number {
    return this.#maxStreamBytes;
  }

  asPresigner(): Presigner {
    return this;
  }

  asStreamer(): Streamer {
    return this;
  }

  asLister(): Lister {
    return this;
  }

  asMultiparter(): Multiparter {
    return this;
  }

  async ping(): Promise<Result<void, ObjectStoreError>> {
    return ok(undefined);
  }

  async put(key: string, content: Uint8Array): Promise<Result<void, ObjectStoreError>> {
    return this.putObject(key, content, "");
  }

  async putObject(
    key: string,
    content: Uint8Array,
    contentType = "",
  ): Promise<Result<void, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const ct = checkContentType(contentType);
    if (!ct.ok) return ct;
    const sz = checkSize(content.byteLength, this.#maxBytes);
    if (!sz.ok) return sz;

    const copy = new Uint8Array(content);
    this.#values.set(key, {
      content: copy,
      contentType: contentTypeOrDefault(contentType),
      etag: objectETag(copy),
      lastModified: this.#clock.now(),
    });
    return ok(undefined);
  }

  async get(key: string): Promise<Result<Uint8Array | undefined, ObjectStoreError>> {
    const res = await this.getObject(key);
    if (!res.ok) return res;
    return ok(res.value?.content);
  }

  async getObject(key: string): Promise<Result<StoredObject | undefined, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;

    const entry = this.#values.get(key);
    if (!entry) return ok(undefined);
    if (entry.content.byteLength > this.#maxBytes) {
      return err(
        storeFailureError(
          this.name,
          `object store '${this.name}': '${key}' is ${entry.content.byteLength} bytes, over the limit of ${this.#maxBytes}`,
          { key },
        ),
      );
    }
    return ok({
      content: new Uint8Array(entry.content),
      contentType: entry.contentType,
      etag: entry.etag,
    });
  }

  async head(key: string): Promise<Result<ObjectMetadata | undefined, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const entry = this.#values.get(key);
    if (!entry) return ok(undefined);
    return ok({
      size: entry.content.byteLength,
      contentType: entry.contentType,
      etag: entry.etag,
      lastModified: entry.lastModified,
    });
  }

  async delete(key: string): Promise<Result<void, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    this.#values.delete(key);
    return ok(undefined);
  }

  async presignRead(
    key: string,
    opts: { readonly expiresMs: number; readonly downloadAs: string },
  ): Promise<Result<SignedUrl, ObjectStoreError>> {
    if (!this.#signer) {
      return err(
        unsupportedError(
          this.name,
          "sign URLs: object-stores.signed-urls.public-base-url is not set, and the signed routes must be mounted",
        ),
      );
    }
    return this.#signer.signRead(this.name, key, opts);
  }

  async presignWrite(
    key: string,
    opts: { readonly contentType: string; readonly size: number; readonly expiresMs: number },
  ): Promise<Result<SignedUrl, ObjectStoreError>> {
    const sz = checkStreamSize(opts.size, this.#maxStreamBytes);
    if (!sz.ok) return sz;
    if (!this.#signer) {
      return err(
        unsupportedError(
          this.name,
          "sign URLs: object-stores.signed-urls.public-base-url is not set, and the signed routes must be mounted",
        ),
      );
    }
    return this.#signer.signWrite(this.name, key, opts);
  }

  async openStream(
    key: string,
    opts?: OpenStreamOptions,
  ): Promise<Result<ObjectStream | undefined, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const entry = this.#values.get(key);
    if (!entry) return ok(undefined);

    let slice = entry.content;
    if (opts?.range) {
      const r = resolveByteRange(opts.range, entry.content.byteLength);
      if (!r.ok) return r;
      slice = r.value.end < r.value.start ? new Uint8Array(0) : entry.content.subarray(r.value.start, r.value.end + 1);
    }
    const body = bytesToReadableStream(slice);
    return ok({
      body,
      size: slice.byteLength,
      contentType: entry.contentType,
      etag: entry.etag,
      async close() {
        try {
          await body.cancel();
        } catch {
          // already locked/closed
        }
      },
    });
  }

  async writeStream(
    key: string,
    stream: ByteStreamInput,
    opts: { readonly contentType: string; readonly size: number },
  ): Promise<Result<void, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const ct = checkContentType(opts.contentType);
    if (!ct.ok) return ct;

    const readRes = await readStreamExact(
      this.name,
      key,
      stream,
      opts.size,
      this.#maxStreamBytes,
    );
    if (!readRes.ok) return readRes;

    const bytes = readRes.value.bytes;
    this.#values.set(key, {
      content: bytes,
      contentType: contentTypeOrDefault(opts.contentType),
      etag: objectETag(bytes),
      lastModified: this.#clock.now(),
    });
    return ok(undefined);
  }

  async listPage(opts: {
    readonly prefix: string;
    readonly after: string;
    readonly limit: number;
  }): Promise<Result<ListPage, ObjectStoreError>> {
    const entries: ListEntry[] = [];
    for (const [k, v] of this.#values.entries()) {
      if (k.startsWith(opts.prefix) && k > opts.after) {
        entries.push({ key: k, size: v.content.byteLength });
      }
    }
    return ok(pageOfEntries(entries, opts.limit));
  }

  #findUpload(upload: Upload): Result<MemoryUpload, ObjectStoreError> {
    const found = this.#uploads.get(upload.id);
    if (!found || found.key !== upload.key) {
      return err(uploadNotFoundError(this.name, upload.key));
    }
    return ok(found);
  }

  async startUpload(
    key: string,
    opts: { readonly contentType: string },
  ): Promise<Result<Upload, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const id = newUploadId();
    this.#uploads.set(id, {
      key,
      contentType: contentTypeOrDefault(opts.contentType),
      startedAt: this.#clock.now(),
      parts: new Map(),
    });
    return ok({ key, id });
  }

  async presignPart(
    upload: Upload,
    partNumber: number,
    opts: { readonly size: number; readonly expiresMs: number },
  ): Promise<Result<SignedUrl, ObjectStoreError>> {
    const sz = checkStreamSize(opts.size, this.#maxStreamBytes);
    if (!sz.ok) return sz;
    const found = this.#findUpload(upload);
    if (!found.ok) return found;
    if (!this.#signer) {
      return err(
        unsupportedError(
          this.name,
          "sign URLs: object-stores.signed-urls.public-base-url is not set, and the signed routes must be mounted",
        ),
      );
    }
    return this.#signer.signPart(this.name, upload, partNumber, opts);
  }

  async writePart(
    upload: Upload,
    partNumber: number,
    stream: ByteStreamInput,
    size: number,
  ): Promise<Result<Part, ObjectStoreError>> {
    const found = this.#findUpload(upload);
    if (!found.ok) return found;

    const readRes = await readStreamExact(
      this.name,
      upload.key,
      stream,
      size,
      this.#maxStreamBytes,
      true,
    );
    if (!readRes.ok) return readRes;

    // Re-check upload in case it was aborted while reading
    const stillFound = this.#findUpload(upload);
    if (!stillFound.ok) return stillFound;

    const etag = partTagFromDigestHex(readRes.value.sha256Hex!);
    stillFound.value.parts.set(partNumber, { data: readRes.value.bytes, etag });
    return ok({ number: partNumber, etag });
  }

  async completeUpload(
    upload: Upload,
    parts: readonly Part[],
  ): Promise<Result<number, ObjectStoreError>> {
    const found = this.#findUpload(upload);
    if (!found.ok) return found;
    const u = found.value;

    const totalRes = checkParts(parts, (n) => {
      const p = u.parts.get(n);
      if (!p) return undefined;
      return { size: p.data.byteLength, etag: p.etag };
    });
    if (!totalRes.ok) return totalRes;

    const total = totalRes.value;
    const limitCheck = checkStreamSize(total, this.#maxStreamBytes);
    if (!limitCheck.ok) {
      this.#uploads.delete(upload.id);
      return limitCheck;
    }

    const combined = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      const stored = u.parts.get(p.number)!;
      combined.set(stored.data, offset);
      offset += stored.data.byteLength;
    }

    this.#values.set(u.key, {
      content: combined,
      contentType: u.contentType,
      etag: objectETag(combined),
      lastModified: this.#clock.now(),
    });
    this.#uploads.delete(upload.id);
    return ok(total);
  }

  async abortUpload(upload: Upload): Promise<Result<void, ObjectStoreError>> {
    const found = this.#uploads.get(upload.id);
    if (found && found.key === upload.key) {
      this.#uploads.delete(upload.id);
    }
    return ok(undefined);
  }

  async abortUploadsBefore(before: Instant): Promise<Result<number, ObjectStoreError>> {
    const cutoff = instantToMillis(before);
    let count = 0;
    for (const [id, u] of this.#uploads.entries()) {
      if (instantToMillis(u.startedAt) < cutoff) {
        this.#uploads.delete(id);
        count++;
      }
    }
    return ok(count);
  }

  cleansUploads(): boolean {
    return true;
  }
}

/**
 * Factory for an in-memory object store (contract section 4).
 */
export function memoryStore(opts: MemoryStoreOptions = {}): StoreFactory {
  return (boot, name) => {
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      return err(`maxBytes must be at least 1, was ${maxBytes}`);
    }
    const maxStreamBytes = opts.maxStreamBytes ?? maxBytes;
    if (!Number.isInteger(maxStreamBytes) || maxStreamBytes < 1) {
      return err(`maxStreamBytes must be at least 1, was ${maxStreamBytes}`);
    }
    return ok(
      new MemoryObjectStore(name, {
        maxBytes,
        maxStreamBytes,
        clock: opts.clock ?? boot.clock,
      }),
    );
  };
}
