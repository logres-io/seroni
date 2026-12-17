import { createHash, timingSafeEqual } from "node:crypto";
import {
  ClientId,
  formatRfc3339,
  instantToMillis,
  serviceError,
  type Instant,
  type Result,
} from "@seroni/core";
import {
  problem,
  route,
  type HttpMethod,
  type HttpMiddleware,
  type Route,
} from "@seroni/http";
import {
  listObjects,
  openStream,
  readUrl,
  type ObjectStore,
  type ObjectStoreError,
} from "@seroni/objectstore";
import { attrStr, currentSpan } from "@seroni/trace";
import {
  LinkOutcome,
  MODULE_ID,
  REDIRECT_EXPIRY_MS,
  RefusalReason,
  SECRET_BYTES,
} from "./constants.ts";
import type { LinksInner } from "./internal.ts";
import {
  asNumber,
  asOptionalNumber,
  asOptionalString,
  asString,
  parseOptionalPgTimestamptz,
  parsePgBytea,
  parsePgTimestamptz,
} from "./pg-helpers.ts";
import { hashSecret, isValidId, parseLanguage, parseSecretQuery } from "./token.ts";

const CACHE_CONTROL_VAL = "private, no-store";
const REFERRER_POLICY_VAL = "no-referrer";
const ROBOTS_TAG_VAL = "noindex, nofollow";
const NOSNIFF_VAL = "nosniff";
const REFUSAL_CSP_VAL =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const REFUSAL_CONTENT_TYPE_VAL = "text/html; charset=utf-8";

const UTF8_ENCODER = new TextEncoder();

const DEFAULT_REFUSAL_HTML_TEXT =
  '<!DOCTYPE html>\n' +
  '<html lang="en">\n' +
  "<head>\n" +
  '<meta charset="utf-8">\n' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
  '<meta name="robots" content="noindex, nofollow">\n' +
  "<title>This link is not valid</title>\n" +
  "<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#222}</style>\n" +
  "</head>\n" +
  "<body>\n" +
  "<h1>This link is not valid</h1>\n" +
  "<p>The link is not valid or has expired. The sender can send you a new one.</p>\n" +
  "</body>\n" +
  "</html>\n";

const DEFAULT_REFUSAL_HTML_BYTES = UTF8_ENCODER.encode(DEFAULT_REFUSAL_HTML_TEXT);

const FIXED_HASH = new Uint8Array(
  createHash("sha256").update("fw document links: no such link", "utf8").digest(),
);

const READ_SQL = `SELECT client_id, token_hash, store, object_key, download_name, expires_at, max_uses, uses, revoked_at
FROM fw_document_links WHERE id = $1`;

const COUNT_SQL = `UPDATE fw_document_links
SET uses = uses + 1, first_used_at = COALESCE(first_used_at, $3), last_used_at = $3
WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > $3 AND (max_uses IS NULL OR uses < max_uses)
RETURNING uses`;

const NON_GET_METHODS: readonly HttpMethod[] = [
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
];

/**
 * Returns a fresh copy of the framework's default `404` refusal HTML page
 * (byte-for-byte identical to Go, Java, and Rust: 491 bytes, no scripts, no external resources).
 */
export function defaultRefusalPage(): Uint8Array {
  return new Uint8Array(DEFAULT_REFUSAL_HTML_BYTES);
}

/**
 * Returns the fixed protective and content headers set on every uniform `404` refusal response
 * (contract §5.2).
 */
export function refusalHeaders(): Readonly<Record<string, string>> {
  return {
    "Cache-Control": CACHE_CONTROL_VAL,
    "Referrer-Policy": REFERRER_POLICY_VAL,
    "X-Robots-Tag": ROBOTS_TAG_VAL,
    "X-Content-Type-Options": NOSNIFF_VAL,
    "Content-Type": REFUSAL_CONTENT_TYPE_VAL,
    "Content-Security-Policy": REFUSAL_CSP_VAL,
  };
}

interface FoundRow {
  readonly clientId: string;
  readonly tokenHash: Uint8Array | undefined;
  readonly store: string;
  readonly objectKey: string;
  readonly downloadName: string | undefined;
  readonly expiresAt: Instant;
  readonly maxUses: number | undefined;
  readonly uses: number;
  readonly revokedAt: Instant | undefined;
}

function extractRawQueryFromUrl(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx < 0) return "";
  const hashIdx = rawUrl.indexOf("#", qIdx + 1);
  return hashIdx >= 0 ? rawUrl.slice(qIdx + 1, hashIdx) : rawUrl.slice(qIdx + 1);
}

function ensureProtectiveHeaders(res: Response): Response {
  const hasCc = res.headers.has("Cache-Control");
  const hasRp = res.headers.has("Referrer-Policy");
  if (hasCc && hasRp) {
    return res;
  }
  const headers = new Headers(res.headers);
  if (!hasCc) headers.set("Cache-Control", CACHE_CONTROL_VAL);
  if (!hasRp) headers.set("Referrer-Policy", REFERRER_POLICY_VAL);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function recordRequest(inner: LinksInner, outcome: LinkOutcome, reason: string): void {
  inner.requests.labels(outcome, reason).inc();
}

function resolveRefusalPage(inner: LinksInner, req: Request): Uint8Array {
  if (inner.page) {
    const lang = parseLanguage(req.headers.get("Accept-Language") ?? "");
    const custom = inner.page(lang);
    if (typeof custom === "string" && custom.length > 0) {
      return UTF8_ENCODER.encode(custom);
    }
    if (custom instanceof Uint8Array && custom.byteLength > 0) {
      return custom;
    }
  }
  return defaultRefusalPage();
}

function refuse(inner: LinksInner, req: Request, reason: RefusalReason, id: string): Response {
  recordRequest(inner, LinkOutcome.REFUSED, reason);
  const span = currentSpan();
  if (span) {
    span.setAttrs([
      attrStr("fw.document_link.outcome", LinkOutcome.REFUSED),
      attrStr("fw.document_link.reason", reason),
    ]);
  }
  if (id.length === 0) {
    inner.logger.debug("document link refused", { reason });
  } else {
    inner.logger.debug("document link refused", { reason, link_id: id });
  }

  const page = resolveRefusalPage(inner, req);
  const headers = new Headers(refusalHeaders());
  headers.set("Content-Length", String(page.byteLength));
  return new Response(page, { status: 404, headers });
}

function failDbOrGate(inner: LinksInner, id: string, step: string, errorMessage: string): Response {
  recordRequest(inner, LinkOutcome.FAILED, "");
  currentSpan()?.setAttr(attrStr("fw.document_link.outcome", LinkOutcome.FAILED));
  inner.logger.warn("document link request failed; no use was spent", {
    link_id: id,
    step,
    error: errorMessage,
  });
  return problem(
    serviceError(503, "UNAVAILABLE", "a service this request needs is unavailable"),
    {
      "Retry-After": "1",
      "Cache-Control": CACHE_CONTROL_VAL,
      "Referrer-Policy": REFERRER_POLICY_VAL,
    },
  );
}

function failStore(inner: LinksInner, id: string, step: string): Response {
  recordRequest(inner, LinkOutcome.FAILED, "");
  currentSpan()?.setAttr(attrStr("fw.document_link.outcome", LinkOutcome.FAILED));
  // Withhold object store error text: it may contain the object key (contract §19).
  inner.logger.warn(
    "document link object store operation failed (error text withheld); no use was spent",
    {
      link_id: id,
      step,
    },
  );
  return problem(
    serviceError(503, "UNAVAILABLE", "a service this request needs is unavailable"),
    {
      "Retry-After": "1",
      "Cache-Control": CACHE_CONTROL_VAL,
      "Referrer-Policy": REFERRER_POLICY_VAL,
    },
  );
}

async function fetchRow(
  inner: LinksInner,
  id: string,
): Promise<Result<FoundRow | undefined, { readonly message: string }>> {
  const res = await inner.db.query(READ_SQL, [id]);
  if (!res.ok) return res;
  const raw = res.value.rows[0];
  if (!raw) {
    return { ok: true, value: undefined };
  }
  return {
    ok: true,
    value: {
      clientId: asString(raw["client_id"]),
      tokenHash: parsePgBytea(raw["token_hash"]),
      store: asString(raw["store"]),
      objectKey: asString(raw["object_key"]),
      downloadName: asOptionalString(raw["download_name"]),
      expiresAt: parsePgTimestamptz(raw["expires_at"]),
      maxUses: asOptionalNumber(raw["max_uses"]),
      uses: asNumber(raw["uses"]),
      revokedAt: parseOptionalPgTimestamptz(raw["revoked_at"]),
    },
  };
}

async function objectPresent(
  store: ObjectStore,
  key: string,
): Promise<Result<boolean, ObjectStoreError>> {
  const listRes = await listObjects(store, { prefix: key, limit: 1 });
  if (listRes.ok) {
    const first = listRes.value.entries[0];
    return { ok: true, value: first !== undefined && first.key === key };
  }
  if (listRes.error.kind !== "unsupported") {
    return listRes;
  }

  const streamRes = await openStream(store, key);
  if (streamRes.ok) {
    if (streamRes.value) {
      await streamRes.value.close();
      return { ok: true, value: true };
    }
    return { ok: true, value: false };
  }
  if (streamRes.error.kind !== "unsupported") {
    return streamRes;
  }

  const getRes = await store.get(key);
  if (!getRes.ok) return getRes;
  return { ok: true, value: getRes.value !== undefined };
}

function isResultLike(
  val: Result<readonly ClientId[], { readonly message: string }> | readonly ClientId[],
): val is Result<readonly ClientId[], { readonly message: string }> {
  return !Array.isArray(val) && typeof val === "object" && val !== null && "ok" in val;
}

/** @internal */
export function buildRoutes(inner: LinksInner): readonly Route[] {
  const pattern = `${inner.path}/:id`;
  const rawQueryByRequest = new WeakMap<Request, string>();

  const protectiveAndCaptureMw: HttpMiddleware = async (state, next) => {
    rawQueryByRequest.set(state.request, state.rawQuery);
    const res = await next(state);
    if (res.status === 429 && state.errorCode === undefined) {
      state.errorCode = "RATE_LIMITED";
    } else if (res.status === 503 && state.errorCode === undefined) {
      state.errorCode = "UNAVAILABLE";
    }
    return ensureProtectiveHeaders(res);
  };

  const methodNotAllowedMw: HttpMiddleware = async (state, next) => {
    state.errorCode = "METHOD_NOT_ALLOWED";
    return next(state);
  };

  const getRoute = route({
    method: "GET",
    path: pattern,
    module: MODULE_ID,
    auth: "public",
    middleware: [protectiveAndCaptureMw, inner.limit],
    handler: async (req, c) => {
      // Step 3: Parse id and raw query secret (malformed refused without DB access).
      const rawId = c.params["id"] ?? "";
      const rawQuery = rawQueryByRequest.get(req) ?? extractRawQueryFromUrl(req.url);

      const idOk = isValidId(rawId);
      const parsedSecret = parseSecretQuery(rawQuery);
      const id = idOk ? rawId : "";

      if (idOk) {
        currentSpan()?.setAttr(attrStr("fw.document_link.id", id));
      }

      if (!parsedSecret) {
        return refuse(inner, req, RefusalReason.MALFORMED, id);
      }
      if (!idOk) {
        parsedSecret.fill(0);
        return refuse(inner, req, RefusalReason.MALFORMED, "");
      }

      const given = hashSecret(parsedSecret);
      parsedSecret.fill(0);

      // Step 4: Read row by id (single partition lookup) and compare SHA-256 in constant time.
      const rowRes = await fetchRow(inner, id);
      if (!rowRes.ok) {
        return failDbOrGate(inner, id, "read", rowRes.error.message);
      }
      const found = rowRes.value;
      const want =
        found?.tokenHash !== undefined && found.tokenHash.byteLength === SECRET_BYTES
          ? found.tokenHash
          : FIXED_HASH;
      const same = timingSafeEqual(given, want);

      // Step 5: Decide from row state, injected clock, and optional client gate.
      const now = inner.clock.now();
      if (!found || !same) {
        return refuse(inner, req, RefusalReason.UNKNOWN, id);
      }
      if (found.revokedAt !== undefined) {
        return refuse(inner, req, RefusalReason.REVOKED, id);
      }
      if (instantToMillis(found.expiresAt) <= instantToMillis(now)) {
        return refuse(inner, req, RefusalReason.EXPIRED, id);
      }
      if (found.maxUses !== undefined && found.uses >= found.maxUses) {
        return refuse(inner, req, RefusalReason.USED_UP, id);
      }

      if (inner.gate !== undefined) {
        const parsedClient = ClientId.parse(found.clientId);
        if (!parsedClient.ok) {
          return refuse(inner, req, RefusalReason.NOT_SERVED, id);
        }
        let activeList: readonly ClientId[];
        try {
          const gateOut = await inner.gate.onlyActive([parsedClient.value]);
          if (isResultLike(gateOut)) {
            if (!gateOut.ok) {
              return failDbOrGate(inner, id, "client gate", gateOut.error.message);
            }
            activeList = gateOut.value;
          } else {
            activeList = gateOut;
          }
        } catch (thrown: unknown) {
          const msg = thrown instanceof Error ? thrown.message : String(thrown);
          return failDbOrGate(inner, id, "client gate", msg);
        }
        if (activeList.length === 0) {
          return refuse(inner, req, RefusalReason.NOT_SERVED, id);
        }
      }

      // Step 6: Confirm store and object existence before signing.
      const store = inner.stores.get(found.store);
      if (!store) {
        inner.logger.warn(
          "a document link names an object store this application does not have",
          {
            link_id: id,
            store: found.store,
          },
        );
        return refuse(inner, req, RefusalReason.MISSING, id);
      }

      const presentRes = await objectPresent(store, found.objectKey);
      if (!presentRes.ok) {
        return failStore(inner, id, "look-up");
      }
      if (!presentRes.value) {
        return refuse(inner, req, RefusalReason.MISSING, id);
      }

      // Step 7: Sign a fresh 1-minute read URL.
      const signedRes = await readUrl(store, found.objectKey, {
        expiresMs: REDIRECT_EXPIRY_MS,
        ...(found.downloadName !== undefined ? { downloadAs: found.downloadName } : {}),
      });
      if (!signedRes.ok) {
        return failStore(inner, id, "sign");
      }
      const signed = signedRes.value;

      // Step 8: Count the use atomically after all checks and signing succeeded.
      const countRes = await inner.db.query(COUNT_SQL, [id, given, formatRfc3339(now)]);
      if (!countRes.ok) {
        return failDbOrGate(inner, id, "count", countRes.error.message);
      }
      const countedRow = countRes.value.rows[0];
      if (!countedRow) {
        return refuse(inner, req, RefusalReason.RACED, id);
      }
      const uses = asNumber(countedRow["uses"]);

      // Step 9: Record success and answer 303 See Other.
      recordRequest(inner, LinkOutcome.REDIRECTED, "");
      currentSpan()?.setAttr(attrStr("fw.document_link.outcome", LinkOutcome.REDIRECTED));
      inner.logger.info("document link used", {
        link_id: id,
        client: found.clientId,
        uses,
      });

      return new Response(null, {
        status: 303,
        headers: {
          Location: signed.url,
          "Cache-Control": CACHE_CONTROL_VAL,
          "Referrer-Policy": REFERRER_POLICY_VAL,
          "X-Robots-Tag": ROBOTS_TAG_VAL,
          "X-Content-Type-Options": NOSNIFF_VAL,
        },
      });
    },
  });

  // Step 1: Register every other HTTP method (HEAD and OPTIONS included) to answer 405 Allow: GET
  // before the rate limit and without reading anything.
  const otherRoutes = NON_GET_METHODS.map((method) =>
    route({
      method,
      path: pattern,
      module: MODULE_ID,
      auth: "public",
      middleware: [methodNotAllowedMw],
      handler: () =>
        problem(
          serviceError(405, "METHOD_NOT_ALLOWED", "method not allowed for this path"),
          {
            Allow: "GET",
            "Cache-Control": CACHE_CONTROL_VAL,
            "Referrer-Policy": REFERRER_POLICY_VAL,
          },
        ),
    }),
  );

  return [getRoute, ...otherRoutes];
}
