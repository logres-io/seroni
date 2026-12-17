import {
  err,
  formatRfc3339,
  ok,
  type ClientId,
  type Context,
  type Instant,
  type Result,
} from "@seroni/core";
import type { DbError, Tx } from "@seroni/db";
import {
  andStep,
  type DomainEvent,
  type Plan,
} from "@seroni/usecase";
import type { LinkRow, LinksInner } from "./internal.ts";

const NOT_SERIALISABLE_MESSAGE =
  "doclinks: a document link is not written as JSON or text: use url() where it belongs";

const INSERT_SQL = `INSERT INTO fw_document_links (
    id, client_id, token_hash, store, object_key, download_name, reference,
    created_at, expires_at, max_uses, principal_id, correlation_id
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`;

const REVOKE_BY_ID_SQL = `UPDATE fw_document_links
SET revoked_at = $3, revoked_correlation_id = $4
WHERE client_id = $1 AND id = $2 AND revoked_at IS NULL`;

const REVOKE_BY_REFERENCE_SQL = `UPDATE fw_document_links
SET revoked_at = $3, revoked_correlation_id = $4
WHERE client_id = $1 AND reference = $2 AND revoked_at IS NULL`;

/** What a document link grants access to: one value in one object store. */
export interface Document {
  /** Name of the object store. */
  readonly store: string;
  /** Object key under the client's prefix. Write each document to its own key and never overwrite it. */
  readonly key: string;
  /**
   * Optional download file name (`Content-Disposition: attachment; filename="..."`).
   * Stored in plain text: never put a person's name here.
   */
  readonly downloadAs?: string;
}

/** Options controlling expiry and optional use limit when creating a link (contract §4.3). */
export interface LinkOptions {
  /** Lifetime from creation in milliseconds (`MIN_EXPIRY_MS..MAX_EXPIRY_MS`); defaults to 30 days. */
  readonly expiresMs?: number;
  /**
   * Optional redirect limit (`1..MAX_USES_LIMIT`); omit for unlimited uses until expiry.
   * Mail security scanners often fetch links before the recipient clicks; limits below ~5 are
   * frequently spent before a human opens the link.
   */
  readonly maxUses?: number;
}

/** Target selector for `Links.revoke` (contract §7). */
export type Revocation =
  | { readonly kind: "by-id"; readonly id: string }
  | { readonly kind: "by-reference"; readonly reference: string };

/** Creates a revocation targeting a single link by its `dl_<TSID>` id (scoped to `ctx.client`). */
export function byId(id: string): Revocation {
  return { kind: "by-id", id };
}

/** Creates a revocation targeting every unrevoked link of `ctx.client` under `reference`. */
export function byReference(reference: string): Revocation {
  return { kind: "by-reference", reference };
}

export const Revocation = {
  byId,
  byReference,
} as const;

/** @internal */
export async function insertLinkRow(tx: Tx, row: LinkRow): Promise<Result<void, DbError>> {
  const res = await tx.execute(INSERT_SQL, [
    row.id,
    row.clientId,
    row.tokenHash,
    row.store,
    row.objectKey,
    row.downloadName ?? null,
    row.reference,
    formatRfc3339(row.createdAt),
    formatRfc3339(row.expiresAt),
    row.maxUses ?? null,
    row.principalId ?? null,
    row.correlationId,
  ]);
  if (!res.ok) return res;
  return ok(undefined);
}

/** @internal */
export function reportLinkCreated(inner: LinksInner, row: LinkRow): void {
  inner.created.inc();
  inner.logger.info("document link created", {
    link_id: row.id,
    client: row.clientId,
    store: row.store,
    expires_at: formatRfc3339(row.expiresAt),
  });
}

/**
 * A newly created document link ready to be committed via `addTo(plan)` inside a use case
 * or `links.write(tx, link)` inside a caller-owned transaction (contract §§4, 17.20).
 *
 * The bearer URL is a credential:
 * - Stored in a private `#url` field so `Object.keys`, `Object.entries`, and spread never expose it.
 * - `toString()`, `valueOf()`, `[Symbol.toPrimitive]()`, and `[Symbol.for("nodejs.util.inspect.custom")]()`
 *   all return `"[document link dl_...]"`.
 * - `toJSON()` always throws so `JSON.stringify` refuses to serialize a link by accident.
 * - Pass `url()` only into the message body that carries it; use `id` everywhere else.
 */
export class DocumentLink {
  readonly #inner: LinksInner;
  readonly #ctx: Context;
  readonly #url: string;
  readonly #row: LinkRow;

  /** @internal */
  constructor(inner: LinksInner, ctx: Context, url: string, row: LinkRow) {
    this.#inner = inner;
    this.#ctx = ctx;
    this.#url = url;
    this.#row = row;
    Object.freeze(this);
  }

  /** The link's non-secret id (`dl_<TSID>`), safe for logs, spans, events, and revocation. */
  get id(): string {
    return this.#row.id;
  }

  /** The instant when this link expires. */
  get expiresAt(): Instant {
    return this.#row.expiresAt;
  }

  /** The optional maximum number of redirects allowed for this link. */
  get maxUses(): number | undefined {
    return this.#row.maxUses;
  }

  /**
   * Returns the bearer URL carrying the secret (`{base}{path}/{id}?k={secret}`).
   * Put this only into the message that carries it; never log it or include it in events,
   * spans, audit rows, or API responses.
   */
  url(): string {
    return this.#url;
  }

  /**
   * Appends this link's insert statement to `plan` in plan order so the link commits atomically
   * with the use case's transaction (contract §4.1).
   */
  addTo<E extends DomainEvent>(plan: Plan<E>): Plan<E> {
    const inner = this.#inner;
    const row = this.#row;
    return andStep(plan, {
      client: this.#ctx.client,
      write: (tx) => insertLinkRow(tx, row),
      afterCommit: () => reportLinkCreated(inner, row),
    });
  }

  /** @internal */
  _belongsTo(inner: LinksInner): boolean {
    return this.#inner === inner;
  }

  /** @internal */
  _row(): LinkRow {
    return this.#row;
  }

  #redacted(): string {
    return `[document link ${this.#row.id}]`;
  }

  toString(): string {
    return this.#redacted();
  }

  valueOf(): string {
    return this.#redacted();
  }

  [Symbol.toPrimitive](): string {
    return this.#redacted();
  }

  /**
   * Always throws: a document link refuses JSON serialization so its secret cannot leak
   * into an HTTP response, log line, event, or audit row by accident (contract §17.20).
   */
  toJSON(): never {
    throw new Error(NOT_SERIALISABLE_MESSAGE);
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.#redacted();
  }
}

/** Alias matching Go/Rust naming (`Link`). */
export { DocumentLink as Link };

/** @internal */
export interface RevokePayload {
  readonly kind: "by-id" | "by-reference";
  readonly clientId: string;
  readonly value: string;
  readonly correlationId: string;
}

/**
 * Plan step that revokes matching unrevoked links of `ctx.client` inside a use case's
 * transaction (contract §7). Links created after this step (including later in the same plan)
 * are untouched, and revoking zero rows is not an error.
 */
export class RevokeStep {
  readonly #inner: LinksInner;
  readonly #ctx: Context;
  readonly #payload: RevokePayload;

  /** @internal */
  constructor(inner: LinksInner, ctx: Context, payload: RevokePayload) {
    this.#inner = inner;
    this.#ctx = ctx;
    this.#payload = payload;
    Object.freeze(this);
  }

  /**
   * Executes the revocation statement directly inside a caller-owned transaction `tx`, returning
   * the number of rows revoked.
   */
  async execute(tx: Tx): Promise<Result<number, DbError>> {
    const res = await this.#revoke(tx);
    if (res.ok) this.#report(res.value);
    return res;
  }

  #revoke(tx: Tx): Promise<Result<number, DbError>> {
    const sql =
      this.#payload.kind === "by-id" ? REVOKE_BY_ID_SQL : REVOKE_BY_REFERENCE_SQL;
    const now = this.#inner.clock.now();
    return tx.execute(sql, [
      this.#payload.clientId,
      this.#payload.value,
      formatRfc3339(now),
      this.#payload.correlationId,
    ]);
  }

  #report(revoked: number): void {
    if (revoked === 0) return;
    this.#inner.revoked.inc(revoked);
    this.#inner.logger.info("document links revoked", {
      client: this.#payload.clientId,
      revoked,
    });
  }

  /**
   * Appends this revocation step to `plan` in plan order so it commits atomically with the
   * use case that withdraws the document (contract §7).
   */
  addTo<E extends DomainEvent>(plan: Plan<E>): Plan<E> {
    let revoked = 0;
    return andStep(plan, {
      client: this.#ctx.client,
      write: async (tx) => {
        const res = await this.#revoke(tx);
        if (!res.ok) return res;
        revoked = res.value;
        return ok(undefined);
      },
      afterCommit: () => this.#report(revoked),
    });
  }
}
