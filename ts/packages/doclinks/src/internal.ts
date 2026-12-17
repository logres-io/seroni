import type { ClientId, Clock, CounterFamily, Ids, Instant, Logger, Result } from "@seroni/core";
import type { Db } from "@seroni/db";
import type { HttpMiddleware } from "@seroni/http";
import type { ObjectStores } from "@seroni/objectstore";

/**
 * Maps a `ClientId` to the object-store key prefix under which that client's documents must lie.
 * The returned prefix must end with `/` and must not be `"/"` alone.
 */
export type ClientPrefixFn = (client: ClientId) => string;

/**
 * Custom HTML refusal page renderer chosen by language tag only (lower-case, `""` when absent).
 * Returning `null`, `undefined`, or an empty value falls back to `defaultRefusalPage()`.
 */
export type RefusalPageFn = (lang: string) => Uint8Array | string | null | undefined;

/**
 * Gate asked by the document-link route whether a link's client is currently `ACTIVE` (contract §9).
 * Defined here so `@seroni/doclinks` does not depend on client-lifecycle packages.
 */
export interface ClientGate {
  onlyActive(
    clients: readonly ClientId[],
  ): Promise<Result<readonly ClientId[], { readonly message: string }> | readonly ClientId[]>;
}

/** @internal */
export interface LinkRow {
  readonly id: string;
  readonly clientId: string;
  readonly tokenHash: Uint8Array;
  readonly store: string;
  readonly objectKey: string;
  readonly downloadName: string | undefined;
  readonly reference: string;
  readonly createdAt: Instant;
  readonly expiresAt: Instant;
  readonly maxUses: number | undefined;
  readonly principalId: string | undefined;
  readonly correlationId: string;
}

/** @internal */
export interface LinksInner {
  readonly db: Db;
  readonly stores: ObjectStores;
  readonly signs: ReadonlyMap<string, boolean>;
  readonly clock: Clock;
  readonly ids: Ids;
  readonly logger: Logger;
  readonly base: string;
  readonly path: string;
  readonly prefix: ClientPrefixFn;
  readonly gate: ClientGate | undefined;
  readonly page: RefusalPageFn | undefined;
  readonly limit: HttpMiddleware;
  readonly created: CounterFamily;
  readonly revoked: CounterFamily;
  readonly requests: CounterFamily;
}
