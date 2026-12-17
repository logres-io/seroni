/** Module id: claims component `"document-links"` and contributes the `fw_document_links` migration set. */
export const MODULE_ID = "document-links";

/** PostgreSQL table holding document link rows. */
export const TABLE_NAME = "fw_document_links";

/** Link id prefix (`dl_<TSID>`). The table is range-partitioned on it. */
export const ID_PREFIX = "dl";

/** Size of a link's random secret in bytes (256 bits). */
export const SECRET_BYTES = 32;

/** Text length of a canonical unpadded base64url-encoded secret (43 characters). */
export const SECRET_TEXT_LEN = 43;

/** Lifetime of the fresh signed object-store URL returned by a redirect: 1 minute (fixed). */
export const REDIRECT_EXPIRY_MS = 60_000;

/** Default link expiry when not specified: 30 days. */
export const DEFAULT_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

/** Shortest allowed link expiry: 1 hour. */
export const MIN_EXPIRY_MS = 60 * 60 * 1000;

/** Longest allowed link expiry: 90 days. */
export const MAX_EXPIRY_MS = 90 * 24 * 60 * 60 * 1000;

/** Maximum allowed use limit: 1,000 redirects. */
export const MAX_USES_LIMIT = 1_000;

/** Partition retention for `fw_document_links`: 105 days (`MAX_EXPIRY_MS` + 15 days). */
export const RETENTION_MS = 105 * 24 * 60 * 60 * 1000;

/** Default route base path (`document-links.path`). */
export const DEFAULT_PATH = "/document-links";

/** Request outcome labels for `fw_document_links_requests_total` and span attribute `fw.document_link.outcome`. */
export const LinkOutcome = {
  REDIRECTED: "redirected",
  REFUSED: "refused",
  FAILED: "failed",
} as const;

export type LinkOutcome = (typeof LinkOutcome)[keyof typeof LinkOutcome];

/** Server-side refusal reason labels for `fw_document_links_requests_total` and span attribute `fw.document_link.reason`. */
export const RefusalReason = {
  MALFORMED: "malformed",
  UNKNOWN: "unknown",
  EXPIRED: "expired",
  USED_UP: "used_up",
  REVOKED: "revoked",
  NOT_SERVED: "not_served",
  MISSING: "missing",
  RACED: "raced",
} as const;

export type RefusalReason = (typeof RefusalReason)[keyof typeof RefusalReason];

/** Typed refusal reasons returned by `Links.newLink` and `Links.revoke` (contract §§4.2, 19). */
export const InvalidLinkReason = {
  NO_CLIENT: "NO_CLIENT",
  UNKNOWN_STORE: "UNKNOWN_STORE",
  CANNOT_SIGN: "CANNOT_SIGN",
  INVALID_KEY: "INVALID_KEY",
  KEY_OUTSIDE_CLIENT: "KEY_OUTSIDE_CLIENT",
  INVALID_DOWNLOAD_NAME: "INVALID_DOWNLOAD_NAME",
  INVALID_REFERENCE: "INVALID_REFERENCE",
  INVALID_EXPIRY: "INVALID_EXPIRY",
  INVALID_MAX_USES: "INVALID_MAX_USES",
  INVALID_ID: "INVALID_ID",
} as const;

export type InvalidLinkReason = (typeof InvalidLinkReason)[keyof typeof InvalidLinkReason];
