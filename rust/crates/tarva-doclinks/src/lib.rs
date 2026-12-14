//! Unauthenticated expiring bearer document download links over object stores
//! (`docs/contracts/document-links.md`).
//!
//! A document link grants any holder access to one object-store value until it expires, reaches
//! its optional use limit, or is revoked:
//!
//! - Made inside a use case's `execute` via [`Links::new_link`], and committed atomically with the
//!   use case's transaction via [`Link::step`] (or written in a caller-owned transaction via
//!   [`Links::write`]).
//! - Revoked atomically in a use case via [`Links::revoke`] (`ById` or `ByReference`, scoped to
//!   the `Context`'s client).
//! - Served by one unauthenticated `GET {path}/{id}?k={secret}` route ([`Links::mount`] or
//!   [`Links::axum_router`]) behind a required rate limit: redirects `303 See Other` to a fresh
//!   1-minute signed object-store URL, or answers one uniform `404` HTML page for every refusal.
//! - Stored in the range-partitioned `fw_document_links` table ([`migration_set`], [`table`]) as a
//!   32-byte SHA-256 hash — never the plaintext secret.

mod link;
mod module;
mod route;
pub mod testing;

pub use link::{
    Document, InvalidLinkError, InvalidLinkReason, Link, LinkOptions, PendingLink, Revocation,
    SECRET_BYTES, SECRET_TEXT_LEN, WriteLinkError, encode_secret, format_link_url, hash_secret,
    is_valid_id, parse_secret_query, valid_reference,
};
pub use module::{
    ClientGate, ClientPrefixFn, DEFAULT_EXPIRY, DEFAULT_PATH, DocumentLinksDeclared,
    DocumentLinksModule, ID_PREFIX, ID_PREFIX_STR, Links, LinksBuilder, LinksOptions, MAX_EXPIRY,
    MAX_USES_LIMIT, MIN_EXPIRY, MODULE_ID, REDIRECT_EXPIRY, RETENTION, RefusalPageFn, TABLE_NAME,
    check_base_url, client_gate_fn, default_client_prefix, link_base, migration_set, settings,
    table, valid_path,
};
pub use route::{
    OUTCOME_FAILED, OUTCOME_REDIRECTED, OUTCOME_REFUSED, REFUSED_EXPIRED, REFUSED_MALFORMED,
    REFUSED_MISSING, REFUSED_NOT_SERVED, REFUSED_RACED, REFUSED_REVOKED, REFUSED_UNKNOWN,
    REFUSED_USED_UP, default_refusal_page, parse_language, refusal_headers,
};
