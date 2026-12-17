import { ok, type Instant, type Result } from "@seroni/core";
import type { Db, DbError } from "@seroni/db";
import {
  TestClient,
  type AppHandler,
  type CompiledHttpApp,
  type HttpHeadersInit,
  type HttpMethod,
} from "@seroni/http";
import {
  asNumber,
  asOptionalNumber,
  asOptionalString,
  asString,
  parseOptionalPgTimestamptz,
  parsePgTimestamptz,
} from "./pg-helpers.ts";
import { defaultRefusalPage, refusalHeaders } from "./route.ts";

/** A committed row of `fw_document_links` (without any secret: none is stored). */
export interface LinkRecord {
  readonly id: string;
  readonly clientId: string;
  readonly store: string;
  readonly objectKey: string;
  readonly downloadName: string | undefined;
  readonly reference: string;
  readonly createdAt: Instant;
  readonly expiresAt: Instant;
  readonly maxUses: number | undefined;
  readonly uses: number;
  readonly firstUsedAt: Instant | undefined;
  readonly lastUsedAt: Instant | undefined;
  readonly revokedAt: Instant | undefined;
  readonly revokedCorrelationId: string | undefined;
  readonly principalId: string | undefined;
  readonly correlationId: string;
}

const RECORDS_SQL = `SELECT id, client_id, store, object_key, download_name, reference,
       created_at, expires_at, max_uses, uses, first_used_at, last_used_at,
       revoked_at, revoked_correlation_id, principal_id, correlation_id
FROM fw_document_links
ORDER BY id`;

/** Returns all committed rows of `fw_document_links`, ordered oldest first (`ORDER BY id`). */
export async function records(db: Db): Promise<Result<readonly LinkRecord[], DbError>> {
  const res = await db.query(RECORDS_SQL);
  if (!res.ok) return res;
  const out: LinkRecord[] = res.value.rows.map((r) => ({
    id: asString(r["id"]),
    clientId: asString(r["client_id"]),
    store: asString(r["store"]),
    objectKey: asString(r["object_key"]),
    downloadName: asOptionalString(r["download_name"]),
    reference: asString(r["reference"]),
    createdAt: parsePgTimestamptz(r["created_at"]),
    expiresAt: parsePgTimestamptz(r["expires_at"]),
    maxUses: asOptionalNumber(r["max_uses"]),
    uses: asNumber(r["uses"]),
    firstUsedAt: parseOptionalPgTimestamptz(r["first_used_at"]),
    lastUsedAt: parseOptionalPgTimestamptz(r["last_used_at"]),
    revokedAt: parseOptionalPgTimestamptz(r["revoked_at"]),
    revokedCorrelationId: asOptionalString(r["revoked_correlation_id"]),
    principalId: asOptionalString(r["principal_id"]),
    correlationId: asString(r["correlation_id"]),
  }));
  return ok(out);
}

const LINK_URL_PATTERN =
  /https?:\/\/[^\s"'<>]*?\/dl_[0-9A-HJKMNP-TV-Z]{13}\?k=[A-Za-z0-9_-]{43}/g;

/** Extracts all document-link URLs from `text` (such as a rendered mail body), in order. */
export function findLinks(text: string): readonly string[] {
  const matches = text.match(LINK_URL_PATTERN);
  return matches ? [...matches] : [];
}

/** Captured HTTP response from `visit` or `visitWith`. */
export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
  readonly location: string | undefined;
}

export interface VisitOptions {
  readonly method?: HttpMethod;
  readonly url: string;
  readonly headers?: HttpHeadersInit;
  readonly remoteAddress?: string;
}

function extractRawTarget(link: string): string {
  const schemeIdx = link.indexOf("://");
  if (schemeIdx >= 0) {
    const pathStart = link.indexOf("/", schemeIdx + 3);
    if (pathStart < 0) return "/";
    const hashIdx = link.indexOf("#", pathStart);
    return hashIdx >= 0 ? link.slice(pathStart, hashIdx) : link.slice(pathStart);
  }
  const hashIdx = link.indexOf("#");
  return hashIdx >= 0 ? link.slice(0, hashIdx) : link;
}

function toClient(target: TestClient | AppHandler | CompiledHttpApp): TestClient {
  return target instanceof TestClient ? target : new TestClient(target);
}

/**
 * Sends `GET` for `linkUrl`'s path and query through the compiled application in process
 * (rate limit and middleware included). Scheme and host are ignored.
 */
export async function visit(
  target: TestClient | AppHandler | CompiledHttpApp,
  linkUrl: string,
): Promise<Answer> {
  return visitWith(target, { method: "GET", url: linkUrl });
}

/** Like `visit`, allowing another HTTP method, request headers, or remote address. */
export async function visitWith(
  target: TestClient | AppHandler | CompiledHttpApp,
  opts: VisitOptions,
): Promise<Answer> {
  const client = toClient(target);
  const path = extractRawTarget(opts.url);
  const res = await client.send({
    method: opts.method ?? "GET",
    path,
    ...(opts.headers !== undefined ? { headers: opts.headers } : {}),
    ...(opts.remoteAddress !== undefined ? { remoteAddress: opts.remoteAddress } : {}),
  });
  const body = new Uint8Array(await res.arrayBuffer());
  const location = res.headers.get("Location") ?? undefined;
  return {
    status: res.status,
    headers: res.headers,
    body,
    location,
  };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const UTF8_ENCODER = new TextEncoder();

/**
 * Reports whether `answer` is the uniform `404` refusal with the framework's default HTML page,
 * exact protective headers, exact `Content-Length`, and no `Location`.
 */
export function isRefused(answer: Answer): boolean {
  return isRefusedWith(answer, defaultRefusalPage());
}

/** Reports whether `answer` is the uniform `404` refusal with a custom application `page`. */
export function isRefusedWith(answer: Answer, page: Uint8Array | string): boolean {
  const expectedBytes = typeof page === "string" ? UTF8_ENCODER.encode(page) : page;
  if (
    answer.status !== 404 ||
    answer.location !== undefined ||
    !bytesEqual(answer.body, expectedBytes)
  ) {
    return false;
  }
  for (const [name, want] of Object.entries(refusalHeaders())) {
    if (answer.headers.get(name) !== want) {
      return false;
    }
  }
  return answer.headers.get("content-length") === String(expectedBytes.byteLength);
}

const PER_REQUEST_HEADERS = new Set([
  "x-correlation-id",
  "traceparent",
  "ratelimit-limit",
  "ratelimit-remaining",
  "ratelimit-reset",
]);

function sameHeaders(a: Headers, b: Headers): boolean {
  for (const [name, val] of a.entries()) {
    const lower = name.toLowerCase();
    if (PER_REQUEST_HEADERS.has(lower)) {
      continue;
    }
    if (b.get(lower) !== val) {
      return false;
    }
  }
  return true;
}

/**
 * Reports whether two `Answer` values are indistinguishable to a client: identical status,
 * identical body bytes, and identical headers excluding per-request framework headers
 * (`X-Correlation-Id`, `traceparent`, `RateLimit-*`).
 */
export function alike(a: Answer, b: Answer): boolean {
  if (a.status !== b.status || !bytesEqual(a.body, b.body)) {
    return false;
  }
  return sameHeaders(a.headers, b.headers) && sameHeaders(b.headers, a.headers);
}

/** Grouped test kit matching Go's `doclinkstest` / Java's `DocumentLinksTesting` (contract §13). */
export const doclinkstest = {
  records,
  find: findLinks,
  visit,
  visitWith,
  refused: isRefused,
  refusedWith: isRefusedWith,
  alike,
} as const;
