import { isIP } from "node:net";
import {
  err,
  instantFromMillis,
  instantToMillis,
  ok,
  parseRfc3339,
  systemClock,
  type Clock,
  type Instant,
  type Logger,
  type Result,
} from "@seroni/core";
import { awsDomain, loadAwsEnvironment, parseEndpoint } from "./aws-credentials.ts";
import { AwsRetryer, networkFailure, type AwsRetryOptions } from "./aws-retry.ts";
import {
  invalidArgumentError,
  storeFailureError,
  uploadNotFoundError,
  type ObjectStoreError,
} from "./errors.ts";
import {
  normalizeCredentials,
  presignS3Url,
  sha256Hex,
  signS3Request,
  type AwsCredentialsInput,
  type AwsCredentialsProvider,
} from "./sigv4.ts";
import { concatChunks, readStreamExact, toAsyncBytes } from "./stream-util.ts";
import {
  SignedUrl,
  type ByteStreamInput,
  type ListEntry,
  type ListPage,
  type Lister,
  type Multiparter,
  type ObjectMetadata,
  type ObjectStore,
  type ObjectStream,
  type OpenStreamOptions,
  type Part,
  type Presigner,
  type StoreFactory,
  type StoredObject,
  type Streamer,
  type Upload,
} from "./types.ts";
import {
  DEFAULT_CONTENT_TYPE,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_STREAM_BYTES,
  MAX_PARTS,
  checkContentType,
  checkKey,
  checkParts,
  checkSize,
  checkStreamSize,
  contentTypeOrDefault,
  isValidBucketName,
} from "./validation.ts";

const EMPTY_PAYLOAD_SHA256 = sha256Hex(new Uint8Array(0));
const DEFAULT_STREAM_PART_BYTES = 8 * 1024 * 1024; // 8 MiB (contract section 14)

export interface S3StoreOptions {
  /** Key prefix inside the bucket (must pass `checkKey`). */
  readonly prefix?: string;
  /** AWS region (defaults to `AWS_REGION`, `AWS_DEFAULT_REGION`, the AWS profile's); without one the store fails. */
  readonly region?: string;
  /** Custom S3-compatible endpoint URL (e.g. LocalStack, MinIO); enables path-style addressing. */
  readonly endpoint?: string;
  /** Force path-style URLs (`<origin>/<bucket>/<key>`) even without a custom endpoint. */
  readonly forcePathStyle?: boolean;
  /**
   * Static credentials, or a provider, which is asked for every request and keeps what it needs to
   * itself. Without it they are found as the AWS SDK finds them (`loadAwsEnvironment`).
   */
  readonly credentials?: AwsCredentialsInput | AwsCredentialsProvider;
  /** Maximum size of a whole-value put/get (default 64 MiB). */
  readonly maxBytes?: number;
  /** Maximum size of a streamed write, write URL, or multipart upload (default 5 GiB). */
  readonly maxStreamBytes?: number;
  /** Whether to run `HeadBucket` at start-up (default `true`). */
  readonly verifyAtStartup?: boolean;
  /** Whether the module's clean-up loop aborts abandoned multipart uploads (default `true`). */
  readonly uploadCleanup?: boolean;
  /** Custom fetch implementation (defaults to global `fetch`). */
  readonly fetchFn?: typeof fetch;
  readonly clock?: Clock;
  /** The wait between attempts and its jitter (tests). */
  readonly retry?: AwsRetryOptions;
  readonly logger?: Logger;
}

// ---------------------------------------------------------------------------
// Minimal S3 XML helpers (zero external dependencies)
// ---------------------------------------------------------------------------

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (_m, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : "";
        }
        if (entity.startsWith("#")) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : "";
        }
        return "";
      }
    }
  });
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  const m = re.exec(xml);
  return m?.[1] !== undefined ? unescapeXml(m[1]) : undefined;
}

function extractXmlBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    if (m[1] !== undefined) out.push(m[1]);
  }
  return out;
}

function normalizeS3ContentType(ct: string | null): string {
  if (!ct || ct.trim().length === 0 || ct.trim().toLowerCase() === "binary/octet-stream") {
    return DEFAULT_CONTENT_TYPE;
  }
  return ct.trim();
}

interface S3HttpError {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/** AWS error codes that a wrong clock can cause (the SDK's list). */
const CLOCK_SKEW_CODES: ReadonlySet<string> = new Set([
  "InvalidSignatureException",
  "SignatureDoesNotMatch",
  "AuthFailure",
  "RequestTimeTooSkewed",
  "AccessDeniedException",
]);
const CLOCK_SKEW_LIMIT_MS = 4 * 60_000;

/** An answer whose body has been read, to be read again by the caller. */
function reread(res: Response, body: string): Response {
  const empty = res.status === 204 || res.status === 304;
  return new Response(empty ? null : body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

async function parseS3Error(res: Response): Promise<S3HttpError> {
  let body = "";
  try {
    body = await res.text();
  } catch {
    // ignore
  }
  return s3ErrorFrom(res, body);
}

function s3ErrorFrom(res: Response, body: string): S3HttpError {
  const code =
    extractXmlTag(body, "Code") ??
    (res.status === 404 ? "NotFound" : `HTTP_${res.status}`);
  const message =
    extractXmlTag(body, "Message") ?? (res.statusText || `S3 responded with status ${res.status}`);
  return { status: res.status, code, message };
}

/** A missing key, and not a missing bucket, which is a failure. */
function isAbsent(e: S3HttpError): boolean {
  return e.code === "NoSuchKey" || (e.status === 404 && e.code === "NotFound");
}

/** S3 may answer 200 to CompleteMultipartUpload and then report the failure in the body. */
async function completionError(res: Response): Promise<S3HttpError | undefined> {
  if (!res.ok) return parseS3Error(res);
  let body: string;
  try {
    body = await res.text();
  } catch {
    return { status: res.status, code: "IncompleteAnswer", message: "the answer broke off" };
  }
  return /<Error[\s>]/.test(body) ? s3ErrorFrom(res, body) : undefined;
}

/**
 * S3 object store driver implemented directly on AWS Signature Version 4 (`node:crypto`)
 * and standard `fetch` (zero external AWS SDK dependencies).
 */
export class S3ObjectStore implements ObjectStore, Presigner, Streamer, Lister, Multiparter {
  readonly name: string;
  readonly #bucket: string;
  readonly #prefix: string; // "" or "<prefix>/"
  readonly #region: string;
  readonly #endpoint: URL | undefined;
  readonly #pathStyle: boolean;
  readonly #credentialsProvider: AwsCredentialsProvider;
  readonly #maxBytes: number;
  readonly #maxStreamBytes: number;
  readonly #cleanup: boolean;
  readonly #fetchFn: typeof fetch;
  readonly #retryer: AwsRetryer;
  #clock: Clock;
  /** AWS's clock less this one, once AWS refused a request for its time. */
  #clockSkewMs = 0;

  private constructor(opts: {
    readonly name: string;
    readonly bucket: string;
    readonly prefix: string;
    readonly region: string;
    readonly endpoint?: URL;
    readonly pathStyle: boolean;
    readonly credentialsProvider: AwsCredentialsProvider;
    readonly maxBytes: number;
    readonly maxStreamBytes: number;
    readonly cleanup: boolean;
    readonly fetchFn: typeof fetch;
    readonly clock: Clock;
    readonly retry: AwsRetryOptions;
  }) {
    this.name = opts.name;
    this.#bucket = opts.bucket;
    this.#prefix = opts.prefix;
    this.#region = opts.region;
    this.#endpoint = opts.endpoint;
    this.#pathStyle = opts.pathStyle;
    this.#credentialsProvider = opts.credentialsProvider;
    this.#maxBytes = opts.maxBytes;
    this.#maxStreamBytes = opts.maxStreamBytes;
    this.#cleanup = opts.cleanup;
    this.#fetchFn = opts.fetchFn;
    this.#clock = opts.clock;
    this.#retryer = new AwsRetryer(opts.retry);
  }

  static async create(
    name: string,
    bucket: string,
    opts: S3StoreOptions = {},
    env?: { get(k: string): string | undefined },
  ): Promise<Result<S3ObjectStore, string>> {
    if (!isValidBucketName(bucket)) {
      return err(`not a valid S3 bucket name: '${bucket}'`);
    }
    let prefix = "";
    if (opts.prefix !== undefined && opts.prefix.length > 0) {
      const pCheck = checkKey(opts.prefix);
      if (!pCheck.ok) {
        return err(`prefix: ${pCheck.error.message}`);
      }
      prefix = `${opts.prefix}/`;
    }
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      return err(`maxBytes must be at least 1, was ${maxBytes}`);
    }
    const maxStreamBytes = opts.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES;
    if (!Number.isInteger(maxStreamBytes) || maxStreamBytes < 1) {
      return err(`maxStreamBytes must be at least 1, was ${maxStreamBytes}`);
    }

    let ownEndpoint: URL | undefined;
    if (opts.endpoint !== undefined && opts.endpoint.length > 0) {
      ownEndpoint = parseEndpoint(opts.endpoint);
      if (ownEndpoint === undefined) return err(`invalid S3 endpoint URL: '${opts.endpoint}'`);
    }

    const clock = opts.clock ?? systemClock();
    const given = opts.credentials;
    const fixed = given === undefined || typeof given === "function" ? undefined : normalizeCredentials(given);
    const credentials = typeof given === "function" ? given : fixed !== undefined ? () => ok(fixed) : undefined;
    const found = await loadAwsEnvironment({
      env: env ?? { get: (k: string) => process.env[k] },
      nowMs: () => instantToMillis(clock.now()),
      ...(opts.region !== undefined ? { region: opts.region } : {}),
      ...(credentials !== undefined ? { credentials } : {}),
      ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
      ...(opts.fetchFn !== undefined ? { fetchFn: opts.fetchFn } : {}),
      ...(opts.retry !== undefined ? { retry: opts.retry } : {}),
    });
    if (!found.ok) return err(`AWS configuration: ${found.error}`);
    const { region, credentials: credentialsProvider, retry } = found.value;

    // The store's own endpoint is an S3-compatible service, addressed by path as in Go; one from the
    // AWS configuration has the bucket in its host name, where the host and its certificate allow it.
    const endpointUrl = ownEndpoint ?? found.value.endpoint;
    const pathStyle =
      opts.forcePathStyle ??
      (ownEndpoint !== undefined ||
        (bucket.includes(".") && endpointUrl?.protocol !== "http:") ||
        isIP(endpointUrl?.hostname.replace(/^\[(.*)\]$/, "$1") ?? "") !== 0);
    const store = new S3ObjectStore({
      name,
      bucket,
      prefix,
      region,
      ...(endpointUrl !== undefined ? { endpoint: endpointUrl } : {}),
      pathStyle,
      credentialsProvider,
      maxBytes,
      maxStreamBytes,
      cleanup: opts.uploadCleanup ?? true,
      fetchFn: found.value.fetchFn ?? fetch,
      clock,
      retry,
    });

    if (opts.verifyAtStartup !== false) {
      const pingRes = await store.ping();
      if (!pingRes.ok) {
        return err(
          `S3 bucket '${bucket}' cannot be reached (it must exist, and the role needs s3:ListBucket; or turn off verifyAtStartup): ${pingRes.error.message}`,
        );
      }
    }

    return ok(store);
  }

  bindClock(clock: Clock): void {
    this.#clock = clock;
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

  #buildUrl(objectKey?: string): URL {
    const keyPart = objectKey !== undefined && objectKey.length > 0 ? objectKey : "";
    if (this.#pathStyle) {
      const origin = this.#endpoint
        ? this.#endpoint.origin
        : `https://s3.${this.#region}.${awsDomain(this.#region)}`;
      const basePath = this.#endpoint ? this.#endpoint.pathname.replace(/\/$/, "") : "";
      const pathStr = keyPart
        ? `${basePath}/${this.#bucket}/${keyPart}`
        : `${basePath}/${this.#bucket}`;
      return new URL(`${origin}${pathStr}`);
    }
    if (this.#endpoint) {
      const host = `${this.#bucket}.${this.#endpoint.host}`;
      const { pathname } = this.#endpoint;
      const pathStr = keyPart ? `${pathname.replace(/\/$/, "")}/${keyPart}` : pathname;
      return new URL(`${this.#endpoint.protocol}//${host}${pathStr}`);
    }
    const host = `${this.#bucket}.s3.${this.#region}.${awsDomain(this.#region)}`;
    const pathStr = keyPart ? `/${keyPart}` : "/";
    return new URL(`https://${host}${pathStr}`);
  }

  #fail(op: string, key: string, detail: string, cause?: unknown): ObjectStoreError {
    return storeFailureError(
      this.name,
      `object store '${this.name}': cannot ${op} '${key}': ${detail}`,
      { key, ...(cause !== undefined ? { cause } : {}) },
    );
  }

  #failStore(what: string, detail: string, cause?: unknown): ObjectStoreError {
    return storeFailureError(
      this.name,
      `object store '${this.name}': cannot ${what}: ${detail}`,
      cause !== undefined ? { cause } : undefined,
    );
  }

  /**
   * Sends a request, again when it failed in a way that can pass (`AwsRetryer`); each attempt is
   * signed anew. The body is bytes in memory, so it can be sent again.
   */
  async #send(opts: {
    readonly method: string;
    readonly fullKey?: string;
    readonly query?: ReadonlyArray<readonly [string, string]>;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: Uint8Array;
    /** The answer may be 200 and still hold an error, which counts as a 500. */
    readonly errorInBody?: boolean;
  }): Promise<Result<Response, { readonly kind: "network" | "credentials"; readonly message: string; readonly cause?: unknown }>> {
    const payloadHash =
      opts.body !== undefined && opts.body.byteLength > 0
        ? sha256Hex(opts.body)
        : EMPTY_PAYLOAD_SHA256;
    const url = this.#buildUrl(opts.fullKey);
    const reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined) {
      reqHeaders["content-length"] = String(opts.body.byteLength);
    }

    let refused: Response | undefined;
    let credentialsFailed = false;
    const sent = await this.#retryer.run<Response>(async () => {
      refused = undefined;
      const credsRes = await this.#credentialsProvider();
      if (!credsRes.ok) {
        credentialsFailed = true;
        return err({ message: credsRes.error, retry: false });
      }
      const signed = signS3Request({
        method: opts.method,
        url,
        ...(opts.query !== undefined ? { query: opts.query } : {}),
        headers: reqHeaders,
        payloadHash,
        region: this.#region,
        credentials: credsRes.value,
        now: instantFromMillis(instantToMillis(this.#clock.now()) + this.#clockSkewMs),
      });
      let response: Response;
      let text: string;
      try {
        response = await this.#fetchFn(signed.url, {
          method: opts.method,
          headers: signed.headers,
          ...(opts.body !== undefined && opts.method !== "GET" && opts.method !== "HEAD"
            ? { body: Buffer.from(opts.body) }
            : {}),
        });
        if (response.ok && opts.errorInBody !== true) return ok(response);
        text = await response.text();
      } catch (e: unknown) {
        return err(networkFailure(e));
      }
      refused = reread(response, text);
      if (response.ok && !/<Error[\s>]/.test(text)) return ok(refused);
      const e = s3ErrorFrom(response, text);
      const retryAfter = response.headers.get("x-amz-retry-after");
      return err({
        message: e.message,
        status: response.ok ? 500 : e.status,
        code: e.code,
        ...(retryAfter !== null ? { retryAfter } : {}),
        ...(this.#clockWasWrong(response, e.code) ? { retry: true } : {}),
      });
    });
    if (sent.ok) return sent;
    if (refused !== undefined) return ok(refused);
    return err({
      kind: credentialsFailed ? "credentials" : "network",
      message: sent.error.message,
      ...(sent.error.cause !== undefined ? { cause: sent.error.cause } : {}),
    });
  }

  /** Whether AWS refused the request for its time; the next one is then signed with AWS's time. */
  #clockWasWrong(response: Response, code: string): boolean {
    if (!CLOCK_SKEW_CODES.has(code)) return false;
    const theirs = Date.parse(response.headers.get("date") ?? "");
    const skewMs = theirs - instantToMillis(this.#clock.now());
    if (Number.isNaN(skewMs) || Math.abs(skewMs - this.#clockSkewMs) <= CLOCK_SKEW_LIMIT_MS) return false;
    this.#clockSkewMs = skewMs;
    return true;
  }

  async ping(): Promise<Result<void, ObjectStoreError>> {
    const res = await this.#send({ method: "HEAD" });
    if (!res.ok) {
      return err(this.#failStore("verify bucket", res.error.message, res.error.cause));
    }
    if (res.value.ok) {
      return ok(undefined);
    }
    const s3Err = await parseS3Error(res.value);
    return err(
      this.#failStore("verify bucket", `${s3Err.code}: ${s3Err.message}`),
    );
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

    const res = await this.#send({
      method: "PUT",
      fullKey: this.#prefix + key,
      headers: { "content-type": contentTypeOrDefault(contentType) },
      body: content,
    });
    if (!res.ok) {
      return err(this.#fail("write", key, res.error.message, res.error.cause));
    }
    if (!res.value.ok) {
      const s3Err = await parseS3Error(res.value);
      return err(this.#fail("write", key, `${s3Err.code}: ${s3Err.message}`));
    }
    await res.value.arrayBuffer().catch(() => {});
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

    const res = await this.#send({
      method: "GET",
      fullKey: this.#prefix + key,
    });
    if (!res.ok) {
      return err(this.#fail("read", key, res.error.message, res.error.cause));
    }
    const resp = res.value;
    if (!resp.ok) {
      const s3Err = await parseS3Error(resp);
      if (isAbsent(s3Err)) {
        return ok(undefined);
      }
      return err(this.#fail("read", key, `${s3Err.code}: ${s3Err.message}`));
    }

    const clHeader = resp.headers.get("content-length");
    if (clHeader !== null) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > this.#maxBytes) {
        await resp.body?.cancel().catch(() => {});
        return err(
          storeFailureError(
            this.name,
            `object store '${this.name}': '${key}' is ${cl} bytes, over the limit of ${this.#maxBytes}`,
            { key },
          ),
        );
      }
    }

    const chunks: Uint8Array[] = [];
    let total = 0;
    if (resp.body) {
      const reader = resp.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            total += value.byteLength;
            if (total > this.#maxBytes) {
              await reader.cancel().catch(() => {});
              return err(
                storeFailureError(
                  this.name,
                  `object store '${this.name}': '${key}' is over the limit of ${this.#maxBytes}`,
                  { key },
                ),
              );
            }
            chunks.push(value);
          }
        }
      } catch (e: unknown) {
        return err(
          this.#fail("read", key, e instanceof Error ? e.message : String(e), e),
        );
      }
    }

    const etag = resp.headers.get("etag") ?? undefined;
    return ok({
      content: concatChunks(chunks, total),
      contentType: normalizeS3ContentType(resp.headers.get("content-type")),
      ...(etag !== undefined ? { etag } : {}),
    });
  }

  async head(key: string): Promise<Result<ObjectMetadata | undefined, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;

    const res = await this.#send({
      method: "HEAD",
      fullKey: this.#prefix + key,
    });
    if (!res.ok) {
      return err(this.#fail("head", key, res.error.message, res.error.cause));
    }
    const resp = res.value;
    if (resp.status === 404) {
      return ok(undefined);
    }
    if (!resp.ok) {
      const s3Err = await parseS3Error(resp);
      return err(this.#fail("head", key, `${s3Err.code}: ${s3Err.message}`));
    }
    const clHeader = resp.headers.get("content-length");
    const size = clHeader !== null && Number.isFinite(Number(clHeader)) ? Number(clHeader) : -1;
    const etag = resp.headers.get("etag") ?? undefined;
    const lmHeader = resp.headers.get("last-modified");
    let lastModified: Instant | undefined;
    if (lmHeader) {
      const ms = Date.parse(lmHeader);
      if (Number.isFinite(ms)) lastModified = instantFromMillis(ms);
    }
    return ok({
      size,
      contentType: normalizeS3ContentType(resp.headers.get("content-type")),
      ...(etag !== undefined ? { etag } : {}),
      ...(lastModified !== undefined ? { lastModified } : {}),
    });
  }

  async delete(key: string): Promise<Result<void, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;

    const res = await this.#send({
      method: "DELETE",
      fullKey: this.#prefix + key,
    });
    if (!res.ok) {
      return err(this.#fail("delete", key, res.error.message, res.error.cause));
    }
    if (!res.value.ok) {
      const s3Err = await parseS3Error(res.value);
      if (isAbsent(s3Err)) return ok(undefined);
      return err(this.#fail("delete", key, `${s3Err.code}: ${s3Err.message}`));
    }
    await res.value.arrayBuffer().catch(() => {});
    return ok(undefined);
  }

  async presignRead(
    key: string,
    opts: { readonly expiresMs: number; readonly downloadAs: string },
  ): Promise<Result<SignedUrl, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const credsRes = await this.#credentialsProvider();
    if (!credsRes.ok) {
      return err(this.#fail("sign a URL for", key, credsRes.error));
    }
    const query: Array<readonly [string, string]> = [];
    if (opts.downloadAs.length > 0) {
      query.push([
        "response-content-disposition",
        `attachment; filename="${opts.downloadAs}"`,
      ]);
    }
    const now = this.#clock.now();
    const expiresSeconds = Math.floor(opts.expiresMs / 1000);
    const { url } = presignS3Url({
      method: "GET",
      url: this.#buildUrl(this.#prefix + key),
      query,
      expiresSeconds,
      region: this.#region,
      credentials: credsRes.value,
      now,
    });
    return ok(
      new SignedUrl({
        method: "GET",
        url,
        headers: {},
        expiresAt: instantFromMillis(instantToMillis(now) + opts.expiresMs),
      }),
    );
  }

  async presignWrite(
    key: string,
    opts: { readonly contentType: string; readonly size: number; readonly expiresMs: number },
  ): Promise<Result<SignedUrl, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const sz = checkStreamSize(opts.size, this.#maxStreamBytes);
    if (!sz.ok) return sz;

    const credsRes = await this.#credentialsProvider();
    if (!credsRes.ok) {
      return err(this.#fail("sign a URL for", key, credsRes.error));
    }
    const ct = contentTypeOrDefault(opts.contentType);
    const now = this.#clock.now();
    const expiresSeconds = Math.floor(opts.expiresMs / 1000);
    const { url } = presignS3Url({
      method: "PUT",
      url: this.#buildUrl(this.#prefix + key),
      headersToSign: {
        "content-length": String(opts.size),
        "content-type": ct,
      },
      expiresSeconds,
      region: this.#region,
      credentials: credsRes.value,
      now,
    });
    return ok(
      new SignedUrl({
        method: "PUT",
        url,
        headers: { "Content-Type": ct },
        expiresAt: instantFromMillis(instantToMillis(now) + opts.expiresMs),
      }),
    );
  }

  async openStream(
    key: string,
    opts?: OpenStreamOptions,
  ): Promise<Result<ObjectStream | undefined, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;

    const reqHeaders: Record<string, string> = {};
    if (opts?.range) {
      if (!Number.isInteger(opts.range.start) || opts.range.start < 0) {
        return err(
          invalidArgumentError(`range start must be a non-negative integer, was ${opts.range.start}`),
        );
      }
      if (
        opts.range.end !== undefined &&
        (!Number.isInteger(opts.range.end) || opts.range.end < opts.range.start)
      ) {
        return err(invalidArgumentError("range end must be an integer >= start"));
      }
      reqHeaders["range"] =
        opts.range.end !== undefined
          ? `bytes=${opts.range.start}-${opts.range.end}`
          : `bytes=${opts.range.start}-`;
    }

    const res = await this.#send({
      method: "GET",
      fullKey: this.#prefix + key,
      headers: reqHeaders,
    });
    if (!res.ok) {
      return err(this.#fail("read", key, res.error.message, res.error.cause));
    }
    const resp = res.value;
    if (!resp.ok) {
      const s3Err = await parseS3Error(resp);
      if (isAbsent(s3Err)) {
        return ok(undefined);
      }
      if (resp.status === 416 || s3Err.code === "InvalidRange") {
        return err(invalidArgumentError(`invalid range for '${key}'`));
      }
      return err(this.#fail("read", key, `${s3Err.code}: ${s3Err.message}`));
    }

    const clHeader = resp.headers.get("content-length");
    const size = clHeader !== null && Number.isFinite(Number(clHeader)) ? Number(clHeader) : -1;
    const etag = resp.headers.get("etag") ?? undefined;
    const body =
      resp.body ??
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });

    return ok({
      body,
      size,
      contentType: normalizeS3ContentType(resp.headers.get("content-type")),
      ...(etag !== undefined ? { etag } : {}),
      async close() {
        try {
          await body.cancel();
        } catch {
          // ignore
        }
      },
    });
  }

  #streamPartSize(): number {
    return Math.max(DEFAULT_STREAM_PART_BYTES, Math.ceil(this.#maxStreamBytes / MAX_PARTS));
  }

  /**
   * Streams to S3 in parts of 8 MiB (or larger when `maxStreamBytes` requires).
   * Streams ending within one part use a single `PutObject`; longer streams use multipart upload
   * and abort automatically on any error (contract section 14).
   */
  async writeStream(
    key: string,
    stream: ByteStreamInput,
    opts: { readonly contentType: string; readonly size: number },
  ): Promise<Result<void, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;
    const ct = checkContentType(opts.contentType);
    if (!ct.ok) return ct;

    let limit = this.#maxStreamBytes;
    if (opts.size > 0) {
      const sz = checkStreamSize(opts.size, limit);
      if (!sz.ok) return sz;
      limit = opts.size;
    }

    const partSize = this.#streamPartSize();
    const contentType = contentTypeOrDefault(opts.contentType);

    let total = 0;
    let pendingChunks: Uint8Array[] = [];
    let pendingLen = 0;
    let upload: Upload | undefined;
    const completedParts: Part[] = [];
    let nextPartNumber = 1;

    const abortIfStarted = async (): Promise<void> => {
      if (upload) {
        // the write has failed already; the module's clean-up aborts an upload that this leaves behind
        void (await this.abortUpload(upload).catch(() => {}));
      }
    };

    const flushPart = async (partBytes: Uint8Array): Promise<Result<void, ObjectStoreError>> => {
      if (!upload) {
        const upRes = await this.startUpload(key, { contentType });
        if (!upRes.ok) return upRes;
        upload = upRes.value;
      }
      const partNo = nextPartNumber++;
      const res = await this.#send({
        method: "PUT",
        fullKey: this.#prefix + key,
        query: [
          ["partNumber", String(partNo)],
          ["uploadId", upload.id],
        ],
        body: partBytes,
      });
      if (!res.ok) {
        return err(this.#fail("write", key, res.error.message, res.error.cause));
      }
      if (!res.value.ok) {
        const s3Err = await parseS3Error(res.value);
        return err(this.#fail("write", key, `${s3Err.code}: ${s3Err.message}`));
      }
      const etag = res.value.headers.get("etag") ?? "";
      await res.value.arrayBuffer().catch(() => {});
      completedParts.push({ number: partNo, etag });
      return ok(undefined);
    };

    try {
      for await (const chunk of toAsyncBytes(stream)) {
        total += chunk.byteLength;
        if (total > limit) {
          await abortIfStarted();
          if (opts.size > 0) {
            return err(
              invalidArgumentError(`the content is longer than the ${opts.size} bytes stated`),
            );
          }
          return err(
            invalidArgumentError(
              `content is ${total} bytes, over the store's stream limit of ${this.#maxStreamBytes}`,
            ),
          );
        }

        let offset = 0;
        while (offset < chunk.byteLength) {
          const space = partSize - pendingLen;
          const take = Math.min(space, chunk.byteLength - offset);
          pendingChunks.push(chunk.subarray(offset, offset + take));
          pendingLen += take;
          offset += take;

          if (pendingLen === partSize) {
            const fullPart = concatChunks(pendingChunks, pendingLen);
            pendingChunks = [];
            pendingLen = 0;
            const flushed = await flushPart(fullPart);
            if (!flushed.ok) {
              await abortIfStarted();
              return flushed;
            }
          }
        }
      }
    } catch (e: unknown) {
      await abortIfStarted();
      return err(this.#fail("write", key, e instanceof Error ? e.message : String(e), e));
    }

    if (opts.size > 0 && total < opts.size) {
      await abortIfStarted();
      return err(
        invalidArgumentError(`the content is ${total} bytes, not the ${opts.size} stated`),
      );
    }

    // If no multipart upload was started, everything fit in a single PutObject
    if (!upload) {
      const whole = concatChunks(pendingChunks, pendingLen);
      const res = await this.#send({
        method: "PUT",
        fullKey: this.#prefix + key,
        headers: { "content-type": contentType },
        body: whole,
      });
      if (!res.ok) {
        return err(this.#fail("write", key, res.error.message, res.error.cause));
      }
      if (!res.value.ok) {
        const s3Err = await parseS3Error(res.value);
        return err(this.#fail("write", key, `${s3Err.code}: ${s3Err.message}`));
      }
      await res.value.arrayBuffer().catch(() => {});
      return ok(undefined);
    }

    // Flush trailing part if any
    const activeUpload = upload;
    if (pendingLen > 0) {
      const tail = concatChunks(pendingChunks, pendingLen);
      const flushed = await flushPart(tail);
      if (!flushed.ok) {
        await abortIfStarted();
        return flushed;
      }
    }

    const completeXml = buildCompleteMultipartXml(completedParts);
    const completeRes = await this.#send({
      method: "POST",
      fullKey: this.#prefix + key,
      query: [["uploadId", activeUpload.id]],
      headers: { "content-type": "application/xml" },
      body: new TextEncoder().encode(completeXml),
      errorInBody: true,
    });
    if (!completeRes.ok) {
      await abortIfStarted();
      return err(this.#fail("write", key, completeRes.error.message, completeRes.error.cause));
    }
    const s3Err = await completionError(completeRes.value);
    if (s3Err !== undefined) {
      await abortIfStarted();
      return err(this.#fail("write", key, `${s3Err.code}: ${s3Err.message}`));
    }
    return ok(undefined);
  }

  async listPage(opts: {
    readonly prefix: string;
    readonly after: string;
    readonly limit: number;
  }): Promise<Result<ListPage, ObjectStoreError>> {
    const entries: ListEntry[] = [];
    let after = opts.after;

    while (true) {
      const query: Array<readonly [string, string]> = [
        ["list-type", "2"],
        ["max-keys", String(opts.limit)],
        ["prefix", this.#prefix + opts.prefix],
      ];
      if (after.length > 0) {
        query.push(["start-after", this.#prefix + after]);
      }

      const res = await this.#send({ method: "GET", query });
      if (!res.ok) {
        return err(this.#failStore("list", res.error.message, res.error.cause));
      }
      if (!res.value.ok) {
        const s3Err = await parseS3Error(res.value);
        return err(this.#failStore("list", `${s3Err.code}: ${s3Err.message}`));
      }

      const xml = await res.value.text();
      const isTruncated = extractXmlTag(xml, "IsTruncated") === "true";
      const contents = extractXmlBlocks(xml, "Contents");

      for (const block of contents) {
        const rawKey = extractXmlTag(block, "Key") ?? "";
        const stripped = rawKey.startsWith(this.#prefix)
          ? rawKey.slice(this.#prefix.length)
          : rawKey;
        after = stripped;
        if (!checkKey(stripped).ok) continue;
        const sizeVal = Number(extractXmlTag(block, "Size") ?? "0");
        entries.push({ key: stripped, size: Number.isFinite(sizeVal) ? sizeVal : 0 });
      }

      const more = isTruncated && contents.length > 0;
      if (entries.length > 0 || !more) {
        const next = more && entries.length > 0 ? entries[entries.length - 1]!.key : "";
        return ok({ entries, next });
      }
    }
  }

  async startUpload(
    key: string,
    opts: { readonly contentType: string },
  ): Promise<Result<Upload, ObjectStoreError>> {
    const k = checkKey(key);
    if (!k.ok) return k;

    const res = await this.#send({
      method: "POST",
      fullKey: this.#prefix + key,
      query: [["uploads", ""]],
      headers: { "content-type": contentTypeOrDefault(opts.contentType) },
    });
    if (!res.ok) {
      return err(this.#fail("start an upload to", key, res.error.message, res.error.cause));
    }
    if (!res.value.ok) {
      const s3Err = await parseS3Error(res.value);
      return err(this.#fail("start an upload to", key, `${s3Err.code}: ${s3Err.message}`));
    }
    const xml = await res.value.text();
    const uploadId = extractXmlTag(xml, "UploadId");
    if (!uploadId) {
      return err(this.#fail("start an upload to", key, "S3 answered without an upload id"));
    }
    return ok({ key, id: uploadId });
  }

  async presignPart(
    upload: Upload,
    partNumber: number,
    opts: { readonly size: number; readonly expiresMs: number },
  ): Promise<Result<SignedUrl, ObjectStoreError>> {
    const k = checkKey(upload.key);
    if (!k.ok) return k;
    const sz = checkStreamSize(opts.size, this.#maxStreamBytes);
    if (!sz.ok) return sz;

    const credsRes = await this.#credentialsProvider();
    if (!credsRes.ok) {
      return err(this.#fail("sign a URL for a part of", upload.key, credsRes.error));
    }
    const now = this.#clock.now();
    const expiresSeconds = Math.floor(opts.expiresMs / 1000);
    const { url } = presignS3Url({
      method: "PUT",
      url: this.#buildUrl(this.#prefix + upload.key),
      query: [
        ["partNumber", String(partNumber)],
        ["uploadId", upload.id],
      ],
      headersToSign: {
        "content-length": String(opts.size),
      },
      expiresSeconds,
      region: this.#region,
      credentials: credsRes.value,
      now,
    });
    return ok(
      new SignedUrl({
        method: "PUT",
        url,
        headers: {},
        expiresAt: instantFromMillis(instantToMillis(now) + opts.expiresMs),
      }),
    );
  }

  async writePart(
    upload: Upload,
    partNumber: number,
    stream: ByteStreamInput,
    size: number,
  ): Promise<Result<Part, ObjectStoreError>> {
    const k = checkKey(upload.key);
    if (!k.ok) return k;
    const sz = checkStreamSize(size, this.#maxStreamBytes);
    if (!sz.ok) return sz;

    const readRes = await readStreamExact(
      this.name,
      upload.key,
      stream,
      size,
      this.#maxStreamBytes,
    );
    if (!readRes.ok) return readRes;

    const res = await this.#send({
      method: "PUT",
      fullKey: this.#prefix + upload.key,
      query: [
        ["partNumber", String(partNumber)],
        ["uploadId", upload.id],
      ],
      body: readRes.value.bytes,
    });
    if (!res.ok) {
      return err(this.#fail("write a part of", upload.key, res.error.message, res.error.cause));
    }
    if (!res.value.ok) {
      const s3Err = await parseS3Error(res.value);
      if (s3Err.code === "NoSuchUpload") {
        return err(uploadNotFoundError(this.name, upload.key));
      }
      return err(this.#fail("write a part of", upload.key, `${s3Err.code}: ${s3Err.message}`));
    }
    const etag = res.value.headers.get("etag") ?? "";
    await res.value.arrayBuffer().catch(() => {});
    return ok({ number: partNumber, etag });
  }

  async completeUpload(
    upload: Upload,
    parts: readonly Part[],
  ): Promise<Result<number, ObjectStoreError>> {
    const k = checkKey(upload.key);
    if (!k.ok) return k;

    // 1. List all stored parts to verify tags and sum total size (contract section 16.1)
    const stored = new Map<number, { readonly size: number; readonly etag: string }>();
    let marker: string | undefined;
    while (true) {
      const query: Array<readonly [string, string]> = [["uploadId", upload.id]];
      if (marker !== undefined) {
        query.push(["part-number-marker", marker]);
      }
      const res = await this.#send({
        method: "GET",
        fullKey: this.#prefix + upload.key,
        query,
      });
      if (!res.ok) {
        return err(
          this.#fail("complete the upload of", upload.key, res.error.message, res.error.cause),
        );
      }
      if (!res.value.ok) {
        const s3Err = await parseS3Error(res.value);
        if (s3Err.code === "NoSuchUpload") {
          return err(uploadNotFoundError(this.name, upload.key));
        }
        return err(
          this.#fail("complete the upload of", upload.key, `${s3Err.code}: ${s3Err.message}`),
        );
      }

      const xml = await res.value.text();
      const isTruncated = extractXmlTag(xml, "IsTruncated") === "true";
      const partBlocks = extractXmlBlocks(xml, "Part");
      for (const block of partBlocks) {
        const num = Number(extractXmlTag(block, "PartNumber") ?? "0");
        const size = Number(extractXmlTag(block, "Size") ?? "0");
        const etag = extractXmlTag(block, "ETag") ?? "";
        if (Number.isInteger(num) && num >= 1) {
          stored.set(num, { size: Number.isFinite(size) ? size : 0, etag });
        }
      }
      if (!isTruncated || partBlocks.length === 0) break;
      marker = extractXmlTag(xml, "NextPartNumberMarker");
      if (!marker) break;
    }

    const totalRes = checkParts(parts, (n) => stored.get(n));
    if (!totalRes.ok) return totalRes;

    const total = totalRes.value;
    const limitCheck = checkStreamSize(total, this.#maxStreamBytes);
    if (!limitCheck.ok) {
      // the module's clean-up aborts an upload that this leaves behind
      void (await this.abortUpload(upload).catch(() => {}));
      return limitCheck;
    }

    const completedParts = parts.map((p) => ({
      number: p.number,
      etag: stored.get(p.number)!.etag,
    }));
    const bodyXml = buildCompleteMultipartXml(completedParts);
    const completeRes = await this.#send({
      method: "POST",
      fullKey: this.#prefix + upload.key,
      query: [["uploadId", upload.id]],
      headers: { "content-type": "application/xml" },
      body: new TextEncoder().encode(bodyXml),
      errorInBody: true,
    });
    if (!completeRes.ok) {
      return err(
        this.#fail(
          "complete the upload of",
          upload.key,
          completeRes.error.message,
          completeRes.error.cause,
        ),
      );
    }
    const s3Err = await completionError(completeRes.value);
    if (s3Err !== undefined) {
      if (s3Err.code === "NoSuchUpload") {
        return err(uploadNotFoundError(this.name, upload.key));
      }
      if (
        s3Err.code === "EntityTooSmall" ||
        s3Err.code === "InvalidPart" ||
        s3Err.code === "InvalidPartOrder"
      ) {
        return err(
          invalidArgumentError(
            `S3 refused the parts of the upload of '${upload.key}': ${s3Err.code}: ${s3Err.message}`,
          ),
        );
      }
      return err(
        this.#fail("complete the upload of", upload.key, `${s3Err.code}: ${s3Err.message}`),
      );
    }
    return ok(total);
  }

  async abortUpload(upload: Upload): Promise<Result<void, ObjectStoreError>> {
    const k = checkKey(upload.key);
    if (!k.ok) return k;

    const res = await this.#send({
      method: "DELETE",
      fullKey: this.#prefix + upload.key,
      query: [["uploadId", upload.id]],
    });
    if (!res.ok) {
      return err(this.#fail("abort the upload of", upload.key, res.error.message, res.error.cause));
    }
    if (!res.value.ok) {
      const s3Err = await parseS3Error(res.value);
      if (s3Err.code !== "NoSuchUpload") {
        return err(
          this.#fail("abort the upload of", upload.key, `${s3Err.code}: ${s3Err.message}`),
        );
      }
    }
    await res.value.arrayBuffer().catch(() => {});
    return ok(undefined);
  }

  async abortUploadsBefore(before: Instant): Promise<Result<number, ObjectStoreError>> {
    const cutoffMs = instantToMillis(before);
    let aborted = 0;
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;

    while (true) {
      const query: Array<readonly [string, string]> = [["uploads", ""]];
      if (this.#prefix.length > 0) {
        query.push(["prefix", this.#prefix]);
      }
      if (keyMarker) query.push(["key-marker", keyMarker]);
      if (uploadIdMarker) query.push(["upload-id-marker", uploadIdMarker]);

      const res = await this.#send({ method: "GET", query });
      if (!res.ok) {
        return err(this.#failStore("list the unfinished uploads", res.error.message, res.error.cause));
      }
      if (!res.value.ok) {
        const s3Err = await parseS3Error(res.value);
        return err(this.#failStore("list the unfinished uploads", `${s3Err.code}: ${s3Err.message}`));
      }

      const xml = await res.value.text();
      const isTruncated = extractXmlTag(xml, "IsTruncated") === "true";
      const uploads = extractXmlBlocks(xml, "Upload");

      for (const block of uploads) {
        const rawKey = extractXmlTag(block, "Key");
        const uploadId = extractXmlTag(block, "UploadId");
        const initiatedRaw = extractXmlTag(block, "Initiated");
        if (!rawKey || !uploadId || !initiatedRaw) continue;
        const parsed = parseRfc3339(initiatedRaw);
        if (!parsed.ok) continue;
        if (instantToMillis(parsed.value) >= cutoffMs) continue;

        const delRes = await this.#send({
          method: "DELETE",
          fullKey: rawKey,
          query: [["uploadId", uploadId]],
        });
        if (!delRes.ok) {
          return err(
            this.#failStore("abort an unfinished upload", delRes.error.message, delRes.error.cause),
          );
        }
        if (!delRes.value.ok) {
          const s3Err = await parseS3Error(delRes.value);
          if (s3Err.code !== "NoSuchUpload") {
            return err(
              this.#failStore("abort an unfinished upload", `${s3Err.code}: ${s3Err.message}`),
            );
          }
        }
        await delRes.value.arrayBuffer().catch(() => {});
        aborted++;
      }

      if (!isTruncated || uploads.length === 0) {
        return ok(aborted);
      }
      keyMarker = extractXmlTag(xml, "NextKeyMarker");
      uploadIdMarker = extractXmlTag(xml, "NextUploadIdMarker");
      if (!keyMarker && !uploadIdMarker) {
        return ok(aborted);
      }
    }
  }

  cleansUploads(): boolean {
    return this.#cleanup;
  }
}

function buildCompleteMultipartXml(parts: readonly Part[]): string {
  let out = "<CompleteMultipartUpload>";
  for (const p of parts) {
    out += `<Part><PartNumber>${p.number}</PartNumber><ETag>${escapeXml(p.etag)}</ETag></Part>`;
  }
  out += "</CompleteMultipartUpload>";
  return out;
}

/**
 * Factory for an S3 object store (contract section 4).
 */
export function s3Store(bucket: string, opts: S3StoreOptions = {}): StoreFactory {
  return (boot, name) =>
    S3ObjectStore.create(
      name,
      bucket,
      {
        ...opts,
        clock: opts.clock ?? boot.clock,
        logger: opts.logger ?? boot.logger,
      },
      boot.env,
    );
}
