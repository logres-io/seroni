import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import {
  err,
  instantFromMillis,
  instantToMillis,
  ok,
  systemClock,
  type Clock,
  type Instant,
  type Result,
} from "@seroni/core";
import {
  invalidArgumentError,
  storeFailureError,
  unsupportedError,
  uploadNotFoundError,
  type ObjectStoreError,
} from "./errors.ts";
import type { RouteSignedStore, UrlSigner } from "./signed-url.ts";
import {
  isUploadId,
  newUploadId,
  pageOfEntries,
  partTagFromDigestHex,
  resolveByteRange,
  toAsyncBytes,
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
  DEFAULT_CONTENT_TYPE,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_STREAM_BYTES,
  MAX_CONTENT_TYPE_LENGTH,
  checkContentType,
  checkKey,
  checkParts,
  checkSize,
  checkStreamSize,
  contentTypeOrDefault,
} from "./validation.ts";

export interface FolderStoreOptions {
  /** Maximum size of a whole-value put/get (default 64 MiB). */
  readonly maxBytes?: number;
  /** Maximum size of a streamed write, write URL, or multipart upload (default 5 GiB). */
  readonly maxStreamBytes?: number;
  readonly clock?: Clock;
}

const UPLOADS_DIR = ".uploads";

function typeFileRel(key: string): string {
  const slash = key.lastIndexOf("/");
  if (slash < 0) return `.${key}.content-type`;
  return `${key.slice(0, slash + 1)}.${key.slice(slash + 1)}.content-type`;
}

function uploadDirRel(id: string): string {
  return `${UPLOADS_DIR}/${id}`;
}

function partFileRel(id: string, partNumber: number): string {
  return `${UPLOADS_DIR}/${id}/${partNumber}`;
}

function isErrno(e: unknown, ...codes: readonly string[]): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code !== undefined && codes.includes(code);
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isStrictlyInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Verifies a relative slash-separated path stays strictly inside `realRoot` without following
 * any symbolic link that escapes `realRoot`.
 */
async function resolveWithinRoot(
  storeName: string,
  realRoot: string,
  relPath: string,
  keyForError?: string,
): Promise<Result<string, ObjectStoreError>> {
  const segments = relPath.split("/");
  if (segments.length === 0) {
    return err(storeFailureError(storeName, `object store '${storeName}': empty relative path`));
  }
  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0")) {
      return err(
        storeFailureError(
          storeName,
          `object store '${storeName}': path escapes store directory`,
          keyForError !== undefined ? { key: keyForError } : undefined,
        ),
      );
    }
    current = path.join(current, seg);
    if (!isStrictlyInsideRoot(realRoot, current)) {
      return err(
        storeFailureError(
          storeName,
          `object store '${storeName}': path escapes store directory`,
          keyForError !== undefined ? { key: keyForError } : undefined,
        ),
      );
    }

    let lst;
    try {
      lst = await lstat(current);
    } catch (e: unknown) {
      if (isErrno(e, "ENOENT", "ENOTDIR")) {
        // Remaining segments do not exist yet; construct lexical path safely
        const full = path.join(realRoot, ...segments);
        if (!isStrictlyInsideRoot(realRoot, full)) {
          return err(
            storeFailureError(
              storeName,
              `object store '${storeName}': path escapes store directory`,
              keyForError !== undefined ? { key: keyForError } : undefined,
            ),
          );
        }
        return ok(full);
      }
      return err(
        storeFailureError(
          storeName,
          `object store '${storeName}': cannot access '${keyForError ?? relPath}': ${e instanceof Error ? e.message : String(e)}`,
          { ...(keyForError !== undefined ? { key: keyForError } : {}), cause: e },
        ),
      );
    }

    if (lst.isSymbolicLink()) {
      let resolved: string;
      try {
        resolved = await realpath(current);
      } catch {
        return err(
          storeFailureError(
            storeName,
            `object store '${storeName}': symbolic link at '${keyForError ?? relPath}' is refused`,
            keyForError !== undefined ? { key: keyForError } : undefined,
          ),
        );
      }
      if (!isInsideRoot(realRoot, resolved)) {
        return err(
          storeFailureError(
            storeName,
            `object store '${storeName}': path '${keyForError ?? relPath}' leads outside store directory via symbolic link`,
            keyForError !== undefined ? { key: keyForError } : undefined,
          ),
        );
      }
      // Refuse symlinks pointing even inside for ancestor directories or targets to match os.Root safety
      if (i < segments.length - 1) {
        return err(
          storeFailureError(
            storeName,
            `object store '${storeName}': symbolic link directory at '${keyForError ?? relPath}' is refused`,
            keyForError !== undefined ? { key: keyForError } : undefined,
          ),
        );
      }
    }
  }

  return ok(current);
}

interface FolderUploadMeta {
  readonly key: string;
  readonly contentType: string;
  readonly startedAt: Instant;
}

/**
 * Local filesystem folder object store (contract section 4).
 * Allowed only when `APP_ENV` is `local` or `test`.
 */
export class FolderObjectStore
  implements ObjectStore, Presigner, Streamer, Lister, Multiparter, RouteSignedStore
{
  readonly name: string;
  readonly #realRoot: string;
  readonly #maxBytes: number;
  readonly #maxStreamBytes: number;
  #clock: Clock;
  #signer: UrlSigner | undefined;

  private constructor(
    name: string,
    realRoot: string,
    maxBytes: number,
    maxStreamBytes: number,
    clock: Clock,
  ) {
    this.name = name;
    this.#realRoot = realRoot;
    this.#maxBytes = maxBytes;
    this.#maxStreamBytes = maxStreamBytes;
    this.#clock = clock;
  }

  /**
   * Opens (creating if missing) a folder object store.
   * Enforces absolute path and `appEnv` in `{"local", "test"}`.
   */
  static async open(
    name: string,
    dir: string,
    appEnv: string,
    opts: FolderStoreOptions = {},
  ): Promise<Result<FolderObjectStore, string>> {
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      return err(`maxBytes must be at least 1, was ${maxBytes}`);
    }
    const maxStreamBytes = opts.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES;
    if (!Number.isInteger(maxStreamBytes) || maxStreamBytes < 1) {
      return err(`maxStreamBytes must be at least 1, was ${maxStreamBytes}`);
    }
    if (!path.isAbsolute(dir)) {
      return err(`directory must be an absolute path, was ${dir}`);
    }
    if (appEnv !== "local" && appEnv !== "test") {
      return err(
        `the folder object store is allowed only when APP_ENV is local or test (it is '${appEnv}'): a folder on one machine is not shared storage; use s3Store when deployed`,
      );
    }
    try {
      await mkdir(dir, { recursive: true, mode: 0o750 });
      const resolved = await realpath(dir);
      const st = await stat(resolved);
      if (!st.isDirectory()) {
        return err(`directory ${dir} is not a directory`);
      }
      return ok(
        new FolderObjectStore(
          name,
          resolved,
          maxBytes,
          maxStreamBytes,
          opts.clock ?? systemClock(),
        ),
      );
    } catch (e: unknown) {
      return err(
        `directory ${dir} cannot be opened: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  get directory(): string {
    return this.#realRoot;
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

  #fail(op: string, key: string, cause: unknown): ObjectStoreError {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return storeFailureError(
      this.name,
      `object store '${this.name}': cannot ${op} '${key}': ${detail}`,
      { key, cause },
    );
  }

  async ping(): Promise<Result<void, ObjectStoreError>> {
    try {
      await access(this.#realRoot);
      return ok(undefined);
    } catch (e: unknown) {
      return err(
        storeFailureError(
          this.name,
          `object store '${this.name}': directory unavailable: ${e instanceof Error ? e.message : String(e)}`,
          { cause: e },
        ),
      );
    }
  }

  async #ensureParentDir(relPath: string, keyForError: string): Promise<Result<string, ObjectStoreError>> {
    const fullRes = await resolveWithinRoot(this.name, this.#realRoot, relPath, keyForError);
    if (!fullRes.ok) return fullRes;
    const full = fullRes.value;
    const parent = path.dirname(full);
    try {
      await mkdir(parent, { recursive: true, mode: 0o750 });
      const resolvedParent = await realpath(parent);
      if (!isInsideRoot(this.#realRoot, resolvedParent)) {
        return err(
          storeFailureError(
            this.name,
            `object store '${this.name}': parent directory of '${keyForError}' escapes store root`,
            { key: keyForError },
          ),
        );
      }
      return ok(full);
    } catch (e: unknown) {
      return err(this.#fail("write", keyForError, e));
    }
  }

  /**
   * Atomically writes `input` into a hidden `.tmp-<hex>` file beside `targetPath` and renames it.
   */
  async #replaceFromStream(
    targetPath: string,
    keyForError: string,
    input: ByteStreamInput,
    statedSize: number,
    limit: number,
    computeHash = false,
  ): Promise<Result<{ readonly size: number; readonly sha256Hex?: string }, ObjectStoreError>> {
    let effectiveLimit = limit;
    if (statedSize > 0) {
      const sz = checkStreamSize(statedSize, limit);
      if (!sz.ok) return sz;
      effectiveLimit = statedSize;
    }

    const parent = path.dirname(targetPath);
    const tmpPath = path.join(parent, `.tmp-${randomBytes(16).toString("hex")}`);
    const hasher = computeHash ? createHash("sha256") : undefined;

    let fh;
    try {
      fh = await open(tmpPath, "wx", 0o640);
    } catch (e: unknown) {
      if (isErrno(e, "ENOENT")) {
        return err(
          storeFailureError(
            this.name,
            `object store '${this.name}': parent directory missing for '${keyForError}'`,
            { key: keyForError, cause: e },
          ),
        );
      }
      return err(this.#fail("write", keyForError, e));
    }

    let total = 0;
    try {
      for await (const chunk of toAsyncBytes(input)) {
        total += chunk.byteLength;
        if (total > effectiveLimit) {
          await fh.close().catch(() => {});
          await unlink(tmpPath).catch(() => {});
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
        await fh.writeFile(chunk); // unlike write, it never stops short
        hasher?.update(chunk);
      }

      if (statedSize > 0 && total < statedSize) {
        await fh.close().catch(() => {});
        await unlink(tmpPath).catch(() => {});
        return err(
          invalidArgumentError(`the content is ${total} bytes, not the ${statedSize} stated`),
        );
      }

      await fh.close();
      await rename(tmpPath, targetPath);
      return ok({
        size: total,
        ...(hasher !== undefined ? { sha256Hex: hasher.digest("hex") } : {}),
      });
    } catch (e: unknown) {
      await fh.close().catch(() => {});
      await unlink(tmpPath).catch(() => {});
      return err(this.#fail("write", keyForError, e));
    }
  }

  async #replaceBytes(
    relPath: string,
    keyForError: string,
    data: Uint8Array,
  ): Promise<Result<void, ObjectStoreError>> {
    const targetRes = await this.#ensureParentDir(relPath, keyForError);
    if (!targetRes.ok) return targetRes;
    const res = await this.#replaceFromStream(
      targetRes.value,
      keyForError,
      data,
      0,
      Number.MAX_SAFE_INTEGER,
    );
    if (!res.ok) return res;
    return ok(undefined);
  }

  async #writeType(key: string, contentType: string): Promise<Result<void, ObjectStoreError>> {
    const ct = contentTypeOrDefault(contentType);
    const rel = typeFileRel(key);
    if (ct === DEFAULT_CONTENT_TYPE) {
      const targetRes = await resolveWithinRoot(this.name, this.#realRoot, rel, key);
      if (!targetRes.ok) return targetRes;
      try {
        await unlink(targetRes.value);
      } catch (e: unknown) {
        if (!isErrno(e, "ENOENT", "ENOTDIR")) {
          return err(this.#fail("write the content type of", key, e));
        }
      }
      return ok(undefined);
    }
    return this.#replaceBytes(rel, key, new TextEncoder().encode(ct));
  }

  async #readContentType(key: string): Promise<Result<string, ObjectStoreError>> {
    const rel = typeFileRel(key);
    const targetRes = await resolveWithinRoot(this.name, this.#realRoot, rel, key);
    if (!targetRes.ok) return targetRes;
    try {
      const lst = await lstat(targetRes.value);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return err(
          storeFailureError(
            this.name,
            `object store '${this.name}': the content type file of '${key}' is not a regular file`,
            { key },
          ),
        );
      }
      if (lst.size > MAX_CONTENT_TYPE_LENGTH) {
        return err(
          storeFailureError(
            this.name,
            `object store '${this.name}': the content type file of '${key}' does not hold a content type`,
            { key },
          ),
        );
      }
      const raw = await readFile(targetRes.value, "utf8");
      if (raw.length === 0 || !checkContentType(raw).ok) {
        return err(
          storeFailureError(
            this.name,
            `object store '${this.name}': the content type file of '${key}' does not hold a content type`,
            { key },
          ),
        );
      }
      return ok(raw);
    } catch (e: unknown) {
      if (isErrno(e, "ENOENT", "ENOTDIR")) {
        return ok(DEFAULT_CONTENT_TYPE);
      }
      return err(this.#fail("read the content type of", key, e));
    }
  }

  /**
   * Stats a key. Regular file -> `{ present: true, fullPath, size, mtimeMs }`.
   * Missing or directory -> `{ present: false }`.
   * Symlink escaping root -> `store-failure`.
   */
  async #statKey(
    key: string,
  ): Promise<
    Result<
      | { readonly present: false }
      | {
          readonly present: true;
          readonly fullPath: string;
          readonly size: number;
          readonly mtimeMs: number;
        },
      ObjectStoreError
    >
  > {
    const fullRes = await resolveWithinRoot(this.name, this.#realRoot, key, key);
    if (!fullRes.ok) return fullRes;
    const fullPath = fullRes.value;
    try {
      const lst = await lstat(fullPath);
      if (lst.isSymbolicLink()) {
        // Already checked inside resolveWithinRoot that escaping symlinks error;
        // internal symlinks are not regular files so treat as absent (matching Go os.Root.Lstat).
        return ok({ present: false });
      }
      if (!lst.isFile()) {
        return ok({ present: false });
      }
      return ok({ present: true, fullPath, size: lst.size, mtimeMs: lst.mtimeMs });
    } catch (e: unknown) {
      if (isErrno(e, "ENOENT", "ENOTDIR")) {
        return ok({ present: false });
      }
      return err(this.#fail("read", key, e));
    }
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

    const written = await this.#replaceBytes(key, key, content);
    if (!written.ok) return written;
    return this.#writeType(key, contentType);
  }

  async get(key: string): Promise<Result<Uint8Array | undefined, ObjectStoreError>> {
    const res = await this.getObject(key);
    if (!res.ok) return res;
    return ok(res.value?.content);
  }

  async getObject(key: string): Promise<Result<StoredObject | undefined, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;

    const stRes = await this.#statKey(key);
    if (!stRes.ok) return stRes;
    if (!stRes.value.present) return ok(undefined);

    if (stRes.value.size > this.#maxBytes) {
      return err(
        storeFailureError(
          this.name,
          `object store '${this.name}': '${key}' is ${stRes.value.size} bytes, over the limit of ${this.#maxBytes}`,
          { key },
        ),
      );
    }

    let data: Uint8Array;
    try {
      const buf = await readFile(stRes.value.fullPath);
      if (buf.byteLength > this.#maxBytes) {
        return err(
          storeFailureError(
            this.name,
            `object store '${this.name}': '${key}' is over the limit of ${this.#maxBytes}`,
            { key },
          ),
        );
      }
      data = new Uint8Array(buf);
    } catch (e: unknown) {
      if (isErrno(e, "ENOENT")) return ok(undefined);
      return err(this.#fail("read", key, e));
    }

    const ctRes = await this.#readContentType(key);
    if (!ctRes.ok) return ctRes;

    return ok({
      content: data,
      contentType: ctRes.value,
    });
  }

  async head(key: string): Promise<Result<ObjectMetadata | undefined, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const stRes = await this.#statKey(key);
    if (!stRes.ok) return stRes;
    if (!stRes.value.present) return ok(undefined);
    const ctRes = await this.#readContentType(key);
    if (!ctRes.ok) return ctRes;
    return ok({
      size: stRes.value.size,
      contentType: ctRes.value,
      lastModified: instantFromMillis(stRes.value.mtimeMs),
    });
  }

  async delete(key: string): Promise<Result<void, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;

    const stRes = await this.#statKey(key);
    if (!stRes.ok) return stRes;
    if (!stRes.value.present) return ok(undefined);

    try {
      await unlink(stRes.value.fullPath);
    } catch (e: unknown) {
      if (!isErrno(e, "ENOENT")) {
        return err(this.#fail("delete", key, e));
      }
    }

    const typeRes = await resolveWithinRoot(this.name, this.#realRoot, typeFileRel(key), key);
    if (typeRes.ok) {
      try {
        await unlink(typeRes.value);
      } catch (e: unknown) {
        if (!isErrno(e, "ENOENT", "ENOTDIR")) {
          return err(this.#fail("delete the content type of", key, e));
        }
      }
    }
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

    const stRes = await this.#statKey(key);
    if (!stRes.ok) return stRes;
    if (!stRes.value.present) return ok(undefined);

    const ctRes = await this.#readContentType(key);
    if (!ctRes.ok) return ctRes;

    const totalSize = stRes.value.size;
    let start = 0;
    let end = totalSize - 1;
    let streamSize = totalSize;

    if (opts?.range) {
      const r = resolveByteRange(opts.range, totalSize);
      if (!r.ok) return r;
      start = r.value.start;
      end = r.value.end;
      streamSize = end < start ? 0 : end - start + 1;
    }

    if (streamSize === 0) {
      const emptyStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
      return ok({
        body: emptyStream,
        size: 0,
        contentType: ctRes.value,
        async close() {},
      });
    }

    const nodeStream = createReadStream(stRes.value.fullPath, { start, end });
    const chunks = nodeStream[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    // Pulled, never pushed: a slow reader must not collect the file in memory.
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await chunks.next();
        if (next.done === true) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(next.value.buffer, next.value.byteOffset, next.value.byteLength));
      },
      cancel() {
        nodeStream.destroy();
      },
    });

    return ok({
      body,
      size: streamSize,
      contentType: ctRes.value,
      async close() {
        nodeStream.destroy();
        try {
          await body.cancel();
        } catch {
          // ignore if locked/closed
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
    if (opts.size > 0) {
      const sz = checkStreamSize(opts.size, this.#maxStreamBytes);
      if (!sz.ok) return sz;
    }

    const targetRes = await this.#ensureParentDir(key, key);
    if (!targetRes.ok) return targetRes;

    const written = await this.#replaceFromStream(
      targetRes.value,
      key,
      stream,
      opts.size,
      this.#maxStreamBytes,
    );
    if (!written.ok) return written;
    return this.#writeType(key, opts.contentType);
  }

  async listPage(opts: {
    readonly prefix: string;
    readonly after: string;
    readonly limit: number;
  }): Promise<Result<ListPage, ObjectStoreError>> {
    const entries: ListEntry[] = [];

    const walk = async (absDir: string, relPrefix: string): Promise<void> => {
      let dirEntries;
      try {
        dirEntries = await readdir(absDir, { withFileTypes: true });
      } catch (e: unknown) {
        if (isErrno(e, "ENOENT")) return;
        throw e;
      }
      for (const d of dirEntries) {
        if (d.name.startsWith(".")) continue;
        const rel = relPrefix.length > 0 ? `${relPrefix}/${d.name}` : d.name;
        const abs = path.join(absDir, d.name);
        if (d.isDirectory()) {
          await walk(abs, rel);
        } else if (d.isFile()) {
          if (!rel.startsWith(opts.prefix) || rel <= opts.after || !checkKey(rel).ok) {
            continue;
          }
          try {
            const st = await lstat(abs);
            if (st.isFile()) {
              entries.push({ key: rel, size: st.size });
            }
          } catch (e: unknown) {
            if (!isErrno(e, "ENOENT")) throw e;
          }
        }
      }
    };

    try {
      await walk(this.#realRoot, "");
    } catch (e: unknown) {
      return err(
        storeFailureError(
          this.name,
          `object store '${this.name}': cannot list: ${e instanceof Error ? e.message : String(e)}`,
          { cause: e },
        ),
      );
    }

    return ok(pageOfEntries(entries, opts.limit));
  }

  async #readUploadMeta(id: string): Promise<Result<FolderUploadMeta | undefined, ObjectStoreError>> {
    if (!isUploadId(id)) return ok(undefined);
    const metaRel = `${uploadDirRel(id)}/meta`;
    const metaRes = await resolveWithinRoot(this.name, this.#realRoot, metaRel);
    if (!metaRes.ok) return metaRes;
    try {
      const text = await readFile(metaRes.value, "utf8");
      const lines = text.split("\n");
      if (lines.length < 3) {
        return err(
          storeFailureError(
            this.name,
            `object store '${this.name}': the upload's meta file is not complete`,
          ),
        );
      }
      const secs = Number(lines[2]);
      if (!/^-?\d{1,15}$/.test(lines[2]!)) {
        return err(
          storeFailureError(
            this.name,
            `object store '${this.name}': the upload's meta file holds no start time`,
          ),
        );
      }
      return ok({
        key: lines[0]!,
        contentType: lines[1]!,
        startedAt: instantFromMillis(Math.trunc(secs) * 1000),
      });
    } catch (e: unknown) {
      if (isErrno(e, "ENOENT", "ENOTDIR")) {
        return ok(undefined);
      }
      return err(
        storeFailureError(
          this.name,
          `object store '${this.name}': cannot read upload metadata: ${e instanceof Error ? e.message : String(e)}`,
          { cause: e },
        ),
      );
    }
  }

  async #requireUpload(upload: Upload): Promise<Result<FolderUploadMeta, ObjectStoreError>> {
    const metaRes = await this.#readUploadMeta(upload.id);
    if (!metaRes.ok) return metaRes;
    if (!metaRes.value || metaRes.value.key !== upload.key) {
      return err(uploadNotFoundError(this.name, upload.key));
    }
    return ok(metaRes.value);
  }

  async #removeUploadDir(id: string): Promise<void> {
    if (!isUploadId(id)) return;
    const dirRes = await resolveWithinRoot(this.name, this.#realRoot, uploadDirRel(id));
    if (!dirRes.ok) return;
    const dirPath = dirRes.value;
    // Remove meta first so concurrent part arrivals immediately see upload as gone (contract 19)
    await unlink(path.join(dirPath, "meta")).catch(() => {});
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await rm(dirPath, { recursive: true, force: true });
        return;
      } catch {
        // retry
      }
    }
  }

  async startUpload(
    key: string,
    opts: { readonly contentType: string },
  ): Promise<Result<Upload, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const id = newUploadId();
    const startedSec = Math.floor(instantToMillis(this.#clock.now()) / 1000);
    const metaText = `${key}\n${contentTypeOrDefault(opts.contentType)}\n${startedSec}\n`;
    const written = await this.#replaceBytes(
      `${uploadDirRel(id)}/meta`,
      key,
      new TextEncoder().encode(metaText),
    );
    if (!written.ok) return written;
    return ok({ key, id });
  }

  async presignPart(
    upload: Upload,
    partNumber: number,
    opts: { readonly size: number; readonly expiresMs: number },
  ): Promise<Result<SignedUrl, ObjectStoreError>> {
    const sz = checkStreamSize(opts.size, this.#maxStreamBytes);
    if (!sz.ok) return sz;
    const u = await this.#requireUpload(upload);
    if (!u.ok) return u;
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
    const u = await this.#requireUpload(upload);
    if (!u.ok) return u;

    const partRel = partFileRel(upload.id, partNumber);
    const targetRes = await resolveWithinRoot(this.name, this.#realRoot, partRel, upload.key);
    if (!targetRes.ok) return targetRes;

    const written = await this.#replaceFromStream(
      targetRes.value,
      upload.key,
      stream,
      size,
      this.#maxStreamBytes,
      true,
    );
    if (!written.ok) {
      if (written.error.kind === "store-failure" && isErrno(written.error.cause, "ENOENT")) {
        return err(uploadNotFoundError(this.name, upload.key));
      }
      return written;
    }

    const etag = partTagFromDigestHex(written.value.sha256Hex!);
    const tagRes = await this.#replaceBytes(
      `${partRel}.tag`,
      upload.key,
      new TextEncoder().encode(etag),
    );
    if (!tagRes.ok) return tagRes;

    // Re-check meta in case upload was aborted concurrently
    const stillThere = await this.#requireUpload(upload);
    if (!stillThere.ok) return stillThere;

    return ok({ number: partNumber, etag });
  }

  async #readStoredPart(
    id: string,
    partNumber: number,
  ): Promise<{ readonly size: number; readonly etag: string; readonly path: string } | undefined> {
    const partRel = partFileRel(id, partNumber);
    const partRes = await resolveWithinRoot(this.name, this.#realRoot, partRel);
    const tagRes = await resolveWithinRoot(this.name, this.#realRoot, `${partRel}.tag`);
    if (!partRes.ok || !tagRes.ok) return undefined;
    try {
      const lst = await lstat(partRes.value);
      if (!lst.isFile()) return undefined;
      const etag = await readFile(tagRes.value, "utf8");
      return { size: lst.size, etag, path: partRes.value };
    } catch {
      return undefined;
    }
  }

  async completeUpload(
    upload: Upload,
    parts: readonly Part[],
  ): Promise<Result<number, ObjectStoreError>> {
    const metaRes = await this.#requireUpload(upload);
    if (!metaRes.ok) return metaRes;
    const meta = metaRes.value;

    const storedMap = new Map<number, { readonly size: number; readonly etag: string; readonly path: string }>();
    for (const p of parts) {
      const sp = await this.#readStoredPart(upload.id, p.number);
      if (sp) {
        storedMap.set(p.number, sp);
      }
    }

    const totalRes = checkParts(parts, (n) => storedMap.get(n));
    if (!totalRes.ok) return totalRes;

    const total = totalRes.value;
    const limitCheck = checkStreamSize(total, this.#maxStreamBytes);
    if (!limitCheck.ok) {
      await this.#removeUploadDir(upload.id);
      return limitCheck;
    }

    const targetRes = await this.#ensureParentDir(meta.key, meta.key);
    if (!targetRes.ok) return targetRes;

    const tmpPath = path.join(path.dirname(targetRes.value), `.tmp-${randomBytes(16).toString("hex")}`);
    try {
      await new Promise<void>((resolve, reject) => {
        const ws = createWriteStream(tmpPath, { flags: "wx", mode: 0o640 });
        ws.on("error", reject);
        ws.on("finish", resolve);

        void (async () => {
          try {
            for (const p of parts) {
              const partPath = storedMap.get(p.number)!.path;
              await new Promise<void>((resPart, rejPart) => {
                const rs = createReadStream(partPath);
                rs.on("error", rejPart);
                rs.on("end", resPart);
                rs.pipe(ws, { end: false });
              });
            }
            ws.end();
          } catch (e) {
            ws.destroy(e instanceof Error ? e : new Error(String(e)));
          }
        })();
      });
      await rename(tmpPath, targetRes.value);
    } catch (e: unknown) {
      await unlink(tmpPath).catch(() => {});
      if (isErrno(e, "ENOENT")) {
        return err(uploadNotFoundError(this.name, upload.key));
      }
      return err(this.#fail("complete the upload of", upload.key, e));
    }

    const ctRes = await this.#writeType(meta.key, meta.contentType);
    if (!ctRes.ok) return ctRes;

    await this.#removeUploadDir(upload.id);
    return ok(total);
  }

  async abortUpload(upload: Upload): Promise<Result<void, ObjectStoreError>> {
    const metaRes = await this.#readUploadMeta(upload.id);
    if (!metaRes.ok) return metaRes;
    if (!metaRes.value || metaRes.value.key !== upload.key) {
      return ok(undefined);
    }
    await this.#removeUploadDir(upload.id);
    return ok(undefined);
  }

  async abortUploadsBefore(before: Instant): Promise<Result<number, ObjectStoreError>> {
    const uploadsPath = path.join(this.#realRoot, UPLOADS_DIR);
    let entries;
    try {
      entries = await readdir(uploadsPath, { withFileTypes: true });
    } catch (e: unknown) {
      if (isErrno(e, "ENOENT")) return ok(0);
      return err(
        storeFailureError(
          this.name,
          `object store '${this.name}': cannot list the uploads: ${e instanceof Error ? e.message : String(e)}`,
          { cause: e },
        ),
      );
    }

    const cutoffMs = instantToMillis(before);
    let count = 0;
    for (const d of entries) {
      if (!isUploadId(d.name)) continue;
      const metaRes = await this.#readUploadMeta(d.name);
      if (!metaRes.ok) continue;
      if (!metaRes.value) {
        // Missing meta file: cleanup orphan directory only if older than cutoff
        try {
          const st = await lstat(path.join(uploadsPath, d.name));
          if (st.mtimeMs < cutoffMs) {
            await this.#removeUploadDir(d.name);
          }
        } catch {
          // ignore
        }
        continue;
      }
      if (instantToMillis(metaRes.value.startedAt) < cutoffMs) {
        await this.#removeUploadDir(d.name);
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
 * Factory for a local folder object store (contract section 4).
 * Allowed only when `APP_ENV` is `local` or `test`.
 */
export function folderStore(dir: string, opts: FolderStoreOptions = {}): StoreFactory {
  return (boot, name) =>
    FolderObjectStore.open(name, dir, boot.appEnv, {
      ...opts,
      clock: opts.clock ?? boot.clock,
    });
}
