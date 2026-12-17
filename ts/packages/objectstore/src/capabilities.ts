import {
  err,
  ok,
  type ClientId,
  type Context,
  type Instant,
  type Result,
} from "@seroni/core";
import {
  invalidArgumentError,
  unsupportedError,
  type ObjectStoreError,
} from "./errors.ts";
import { observeOp, unwrapStore } from "./metrics.ts";
import type {
  ByteStreamInput,
  ListOptions,
  ListPage,
  Lister,
  Multiparter,
  ObjectMetadata,
  ObjectStore,
  ObjectStream,
  OpenStreamOptions,
  Part,
  PartUrlOptions,
  Presigner,
  ReadUrlOptions,
  SignedUrl,
  StoredObject,
  Streamer,
  Upload,
  UploadOptions,
  WriteStreamOptions,
  WriteUrlOptions,
} from "./types.ts";
import {
  MAX_LIST_LIMIT,
  checkContentType,
  checkDownloadName,
  checkExpiryMs,
  checkKey,
  checkPartArgs,
  checkPartsList,
  checkPrefix,
  checkUpload,
  contentTypeOrDefault,
} from "./validation.ts";

/**
 * Returns a signed URL that answers `GET` with the value of `key` until it expires
 * (contract section 12). Does not check whether the key currently exists.
 */
export async function readUrl(
  store: ObjectStore,
  key: string,
  opts: ReadUrlOptions = {},
): Promise<Result<SignedUrl, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const presigner = inner.asPresigner?.();
  if (!presigner) {
    return err(unsupportedError(inner.name, "sign URLs"));
  }
  const k = checkKey(key);
  if (!k.ok) return k;
  const downloadAs = opts.downloadAs ?? "";
  const dl = checkDownloadName(downloadAs);
  if (!dl.ok) return dl;
  const exp = checkExpiryMs(opts.expiresMs);
  if (!exp.ok) return exp;

  return observeOp(inner.name, "presign_read", observer, () =>
    presigner.presignRead(key, { expiresMs: exp.value, downloadAs }),
  );
}

/**
 * Returns a signed URL that accepts a `PUT` of exact `opts.size` bytes and `opts.contentType`
 * until it expires (contract section 12).
 */
export async function writeUrl(
  store: ObjectStore,
  key: string,
  opts: WriteUrlOptions,
): Promise<Result<SignedUrl, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const presigner = inner.asPresigner?.();
  if (!presigner) {
    return err(unsupportedError(inner.name, "sign URLs"));
  }
  const k = checkKey(key);
  if (!k.ok) return k;
  const rawCt = opts.contentType ?? "";
  const ct = checkContentType(rawCt);
  if (!ct.ok) return ct;
  if (!Number.isInteger(opts.size) || opts.size < 1) {
    return err(
      invalidArgumentError(
        `a write URL states the exact size, at least 1 byte, was ${opts.size}`,
      ),
    );
  }
  const exp = checkExpiryMs(opts.expiresMs);
  if (!exp.ok) return exp;

  return observeOp(inner.name, "presign_write", observer, () =>
    presigner.presignWrite(key, {
      contentType: contentTypeOrDefault(rawCt),
      size: opts.size,
      expiresMs: exp.value,
    }),
  );
}

/**
 * Opens a stored value for streaming read (contract section 14).
 * Returns `undefined` when absent. No size limit.
 */
export async function openStream(
  store: ObjectStore,
  key: string,
  opts?: OpenStreamOptions,
): Promise<Result<ObjectStream | undefined, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const streamer = inner.asStreamer?.();
  if (!streamer) {
    return err(unsupportedError(inner.name, "stream values"));
  }
  const k = checkKey(key);
  if (!k.ok) return k;

  return observeOp(inner.name, "open_stream", observer, () =>
    streamer.openStream(key, opts),
  );
}

/**
 * Writes a stream to `key`, replacing any earlier value atomically for readers
 * (contract section 14).
 */
export async function writeStream(
  store: ObjectStore,
  key: string,
  stream: ByteStreamInput,
  opts: WriteStreamOptions = {},
): Promise<Result<void, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const streamer = inner.asStreamer?.();
  if (!streamer) {
    return err(unsupportedError(inner.name, "stream values"));
  }
  const k = checkKey(key);
  if (!k.ok) return k;
  const rawCt = opts.contentType ?? "";
  const ct = checkContentType(rawCt);
  if (!ct.ok) return ct;
  const size = opts.size ?? 0;
  if (!Number.isInteger(size) || size < 0) {
    return err(invalidArgumentError(`a size is not negative, was ${size}`));
  }

  return observeOp(inner.name, "write_stream", observer, () =>
    streamer.writeStream(key, stream, {
      contentType: contentTypeOrDefault(rawCt),
      size,
    }),
  );
}

/**
 * Lists keys starting with `opts.prefix` and strictly greater than `opts.after`,
 * in ascending ASCII byte order, up to `opts.limit` entries (contract section 15).
 */
export async function listObjects(
  store: ObjectStore,
  opts: ListOptions = {},
): Promise<Result<ListPage, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const lister = inner.asLister?.();
  if (!lister) {
    return err(unsupportedError(inner.name, "list keys"));
  }
  const prefix = opts.prefix ?? "";
  const p = checkPrefix(prefix);
  if (!p.ok) return p;

  const after = opts.after ?? "";
  if (after.length > 0) {
    const a = checkKey(after);
    if (!a.ok) {
      return err(invalidArgumentError(`after: ${a.error.message}`));
    }
  }

  let limit = opts.limit ?? 0;
  if (limit === 0) {
    limit = MAX_LIST_LIMIT;
  } else if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    return err(
      invalidArgumentError(`a listing's limit is 1 to ${MAX_LIST_LIMIT}, was ${limit}`),
    );
  }

  return observeOp(inner.name, "list", observer, () =>
    lister.listPage({ prefix, after, limit }),
  );
}

/** Alias for `listObjects`. */
export const list = listObjects;

/** Reads metadata (size, content type, optional ETag) for a key without transferring bytes. */
export async function headObject(
  store: ObjectStore,
  key: string,
): Promise<Result<ObjectMetadata | undefined, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  if (!inner.head) {
    return err(unsupportedError(inner.name, "read object metadata"));
  }
  const k = checkKey(key);
  if (!k.ok) return k;
  return observeOp(inner.name, "head", observer, () => inner.head!(key));
}

/** Begins a multipart upload to `key` (contract section 16). */
export async function startUpload(
  store: ObjectStore,
  key: string,
  opts: UploadOptions = {},
): Promise<Result<Upload, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const multiparter = inner.asMultiparter?.();
  if (!multiparter) {
    return err(unsupportedError(inner.name, "take multipart uploads"));
  }
  const k = checkKey(key);
  if (!k.ok) return k;
  const rawCt = opts.contentType ?? "";
  const ct = checkContentType(rawCt);
  if (!ct.ok) return ct;

  return observeOp(inner.name, "start_upload", observer, () =>
    multiparter.startUpload(key, { contentType: contentTypeOrDefault(rawCt) }),
  );
}

/** Signs a URL for uploading one part of a multipart upload (contract section 16). */
export async function partUrl(
  store: ObjectStore,
  upload: Upload,
  partNumber: number,
  opts: PartUrlOptions,
): Promise<Result<SignedUrl, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const multiparter = inner.asMultiparter?.();
  if (!multiparter) {
    return err(unsupportedError(inner.name, "take multipart uploads"));
  }
  const pa = checkPartArgs(upload, partNumber, opts.size);
  if (!pa.ok) return pa;
  const exp = checkExpiryMs(opts.expiresMs);
  if (!exp.ok) return exp;

  return observeOp(inner.name, "presign_part", observer, () =>
    multiparter.presignPart(upload, partNumber, {
      size: opts.size,
      expiresMs: exp.value,
    }),
  );
}

/** Writes one part of a multipart upload directly from the application (contract section 16). */
export async function writePart(
  store: ObjectStore,
  upload: Upload,
  partNumber: number,
  stream: ByteStreamInput,
  size: number,
): Promise<Result<Part, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const multiparter = inner.asMultiparter?.();
  if (!multiparter) {
    return err(unsupportedError(inner.name, "take multipart uploads"));
  }
  const pa = checkPartArgs(upload, partNumber, size);
  if (!pa.ok) return pa;

  return observeOp(inner.name, "write_part", observer, () =>
    multiparter.writePart(upload, partNumber, stream, size),
  );
}

/**
 * Completes a multipart upload from its parts in ascending order, returning total size in bytes
 * (contract section 16).
 */
export async function completeUpload(
  store: ObjectStore,
  upload: Upload,
  parts: readonly Part[],
): Promise<Result<number, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const multiparter = inner.asMultiparter?.();
  if (!multiparter) {
    return err(unsupportedError(inner.name, "take multipart uploads"));
  }
  const u = checkUpload(upload);
  if (!u.ok) return u;
  const pl = checkPartsList(parts);
  if (!pl.ok) return pl;

  return observeOp(inner.name, "complete_upload", observer, () =>
    multiparter.completeUpload(upload, parts),
  );
}

/** Aborts a multipart upload; aborting an unknown or finished upload is not an error. */
export async function abortUpload(
  store: ObjectStore,
  upload: Upload,
): Promise<Result<void, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const multiparter = inner.asMultiparter?.();
  if (!multiparter) {
    return err(unsupportedError(inner.name, "take multipart uploads"));
  }
  const u = checkUpload(upload);
  if (!u.ok) return u;

  return observeOp(inner.name, "abort_upload", observer, () =>
    multiparter.abortUpload(upload),
  );
}

/** Aborts every unfinished multipart upload started before `before`; returns count aborted. */
export async function abortUploadsBefore(
  store: ObjectStore,
  before: Instant,
): Promise<Result<number, ObjectStoreError>> {
  const { inner, observer } = unwrapStore(store);
  const multiparter = inner.asMultiparter?.();
  if (!multiparter) {
    return err(unsupportedError(inner.name, "take multipart uploads"));
  }

  return observeOp(inner.name, "abort_uploads_before", observer, () =>
    multiparter.abortUploadsBefore(before),
  );
}

// ---------------------------------------------------------------------------
// Client / prefix scoping (contract section 17.3)
// ---------------------------------------------------------------------------

/**
 * Returns a view of `store` scoped strictly under `prefix/` (e.g. `clients/<clientId>`).
 * Every key passed to operations is validated and prefixed with `${prefix}/`, and listing
 * results have `${prefix}/` stripped so callers cannot read or write outside their scope.
 */
export function prefixScopedStore(
  store: ObjectStore,
  prefix: string,
): Result<ObjectStore, ObjectStoreError> {
  const pCheck = checkKey(prefix);
  if (!pCheck.ok) {
    return err(invalidArgumentError(`scope prefix: ${pCheck.error.message}`));
  }
  const slashPrefix = `${prefix}/`;

  const scopeKey = (key: string): Result<string, ObjectStoreError> => {
    const k = checkKey(key);
    if (!k.ok) return k;
    const full = `${slashPrefix}${key}`;
    const f = checkKey(full);
    if (!f.ok) return f;
    return ok(full);
  };

  const innerPresigner = store.asPresigner?.();
  const scopedPresigner: Presigner | undefined = innerPresigner
    ? {
        async presignRead(key, opts) {
          const full = scopeKey(key);
          if (!full.ok) return full;
          return innerPresigner.presignRead(full.value, opts);
        },
        async presignWrite(key, opts) {
          const full = scopeKey(key);
          if (!full.ok) return full;
          return innerPresigner.presignWrite(full.value, opts);
        },
      }
    : undefined;

  const innerStreamer = store.asStreamer?.();
  const scopedStreamer: Streamer | undefined = innerStreamer
    ? {
        async openStream(key, opts) {
          const full = scopeKey(key);
          if (!full.ok) return full;
          return innerStreamer.openStream(full.value, opts);
        },
        async writeStream(key, stream, opts) {
          const full = scopeKey(key);
          if (!full.ok) return full;
          return innerStreamer.writeStream(full.value, stream, opts);
        },
      }
    : undefined;

  const innerLister = store.asLister?.();
  const scopedLister: Lister | undefined = innerLister
    ? {
        async listPage(opts) {
          const fullPrefix = opts.prefix.length > 0 ? `${slashPrefix}${opts.prefix}` : slashPrefix;
          const p = checkPrefix(fullPrefix);
          if (!p.ok) return p;

          let fullAfter = "";
          if (opts.after.length > 0) {
            const a = scopeKey(opts.after);
            if (!a.ok) return a;
            fullAfter = a.value;
          }

          const res = await innerLister.listPage({
            prefix: fullPrefix,
            after: fullAfter,
            limit: opts.limit,
          });
          if (!res.ok) return res;

          const entries = res.value.entries
            .filter((e) => e.key.startsWith(slashPrefix))
            .map((e) => ({
              key: e.key.slice(slashPrefix.length),
              size: e.size,
            }));
          const next = res.value.next.startsWith(slashPrefix)
            ? res.value.next.slice(slashPrefix.length)
            : "";
          return ok({ entries, next });
        },
      }
    : undefined;

  const innerMultiparter = store.asMultiparter?.();
  const scopedMultiparter: Multiparter | undefined = innerMultiparter
    ? {
        async startUpload(key, opts) {
          const full = scopeKey(key);
          if (!full.ok) return full;
          const res = await innerMultiparter.startUpload(full.value, opts);
          if (!res.ok) return res;
          return ok({ key, id: res.value.id });
        },
        async presignPart(upload, partNumber, opts) {
          const full = scopeKey(upload.key);
          if (!full.ok) return full;
          return innerMultiparter.presignPart({ key: full.value, id: upload.id }, partNumber, opts);
        },
        async writePart(upload, partNumber, stream, size) {
          const full = scopeKey(upload.key);
          if (!full.ok) return full;
          return innerMultiparter.writePart({ key: full.value, id: upload.id }, partNumber, stream, size);
        },
        async completeUpload(upload, parts) {
          const full = scopeKey(upload.key);
          if (!full.ok) return full;
          return innerMultiparter.completeUpload({ key: full.value, id: upload.id }, parts);
        },
        async abortUpload(upload) {
          const full = scopeKey(upload.key);
          if (!full.ok) return full;
          return innerMultiparter.abortUpload({ key: full.value, id: upload.id });
        },
        async abortUploadsBefore() {
          return err(
            unsupportedError(
              store.name,
              "abort uploads across all tenants from a scoped store",
            ),
          );
        },
        cleansUploads() {
          return false;
        },
      }
    : undefined;

  const scoped: ObjectStore = {
    get name(): string {
      return store.name;
    },
    async put(key: string, content: Uint8Array): Promise<Result<void, ObjectStoreError>> {
      const full = scopeKey(key);
      if (!full.ok) return full;
      return store.put(full.value, content);
    },
    async putObject(
      key: string,
      content: Uint8Array,
      contentType?: string,
    ): Promise<Result<void, ObjectStoreError>> {
      const full = scopeKey(key);
      if (!full.ok) return full;
      return store.putObject(full.value, content, contentType);
    },
    async get(key: string): Promise<Result<Uint8Array | undefined, ObjectStoreError>> {
      const full = scopeKey(key);
      if (!full.ok) return full;
      return store.get(full.value);
    },
    async getObject(key: string): Promise<Result<StoredObject | undefined, ObjectStoreError>> {
      const full = scopeKey(key);
      if (!full.ok) return full;
      return store.getObject(full.value);
    },
    ...(store.head
      ? {
          async head(key: string): Promise<Result<ObjectMetadata | undefined, ObjectStoreError>> {
            const full = scopeKey(key);
            if (!full.ok) return full;
            return store.head!(full.value);
          },
        }
      : {}),
    async delete(key: string): Promise<Result<void, ObjectStoreError>> {
      const full = scopeKey(key);
      if (!full.ok) return full;
      return store.delete(full.value);
    },
    asPresigner: () => scopedPresigner,
    asStreamer: () => scopedStreamer,
    asLister: () => scopedLister,
    asMultiparter: () => scopedMultiparter,
  };

  return ok(scoped);
}

/**
 * Returns a tenant-scoped view of `store` under `clients/<clientId>/` (contract section 17.3).
 * Accepts either a `Context` (reading `ctx.client`) or a `ClientId`.
 */
export function clientScopedStore(
  store: ObjectStore,
  ctxOrClient: Context | ClientId,
): Result<ObjectStore, ObjectStoreError> {
  const clientId = typeof ctxOrClient === "string" ? ctxOrClient : ctxOrClient.client;
  return prefixScopedStore(store, `clients/${clientId}`);
}
