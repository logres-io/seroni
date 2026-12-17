import { randomBytes } from "node:crypto";
import {
  ClientId,
  Setting,
  err,
  instantFromMillis,
  instantToMillis,
  ok,
  startupError,
  type Boot,
  type Context,
  type CounterFamily,
  type Declarations,
  type Module,
  type Result,
  type SettingHandle,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import type { Db, Tx } from "@seroni/db";
import type { HttpMiddleware, Route } from "@seroni/http";
import {
  checkDownloadName,
  checkKey,
  readUrl,
  type ObjectStores,
} from "@seroni/objectstore";
import {
  DEFAULT_EXPIRY_MS,
  DEFAULT_PATH,
  ID_PREFIX,
  InvalidLinkReason,
  MAX_EXPIRY_MS,
  MAX_USES_LIMIT,
  MIN_EXPIRY_MS,
  MODULE_ID,
  REDIRECT_EXPIRY_MS,
  SECRET_BYTES,
  TABLE_NAME,
} from "./constants.ts";
import {
  databaseWriteLinkError,
  foreignLinkError,
  invalidLinkError,
  type InvalidLinkError,
  type WriteLinkError,
} from "./errors.ts";
import type {
  ClientGate,
  ClientPrefixFn,
  LinkRow,
  LinksInner,
  RefusalPageFn,
} from "./internal.ts";
import {
  DocumentLink,
  RevokeStep,
  insertLinkRow,
  reportLinkCreated,
  type Document,
  type LinkOptions,
  type Revocation,
} from "./link.ts";
import { DOCLINKS_MIGRATIONS } from "./migrations.ts";
import { buildRoutes } from "./route.ts";
import {
  buildLinkUrl,
  checkBaseUrl,
  hashSecret,
  isValidId,
  linkBase,
  validPath,
  validReference,
} from "./token.ts";

/** Declared configuration settings for the `document-links` module (contract §12). */
export const DocumentLinksSettings = {
  PUBLIC_BASE_URL: Setting.string(
    "document-links.public-base-url",
    "Where readers reach the application: an absolute https URL without query or fragment (http only when APP_ENV is local or test). Defaults to auth.public-base-url.",
  ).optional(),
  PATH: Setting.string(
    "document-links.path",
    "The base path of the document-link route: literal segments, starting with / and not ending with one.",
  ).default(DEFAULT_PATH),
} as const;

/**
 * Default client object-store key prefix (`clients/{client}/`), matching client-lifecycle exports
 * and purge prefixes (contract §4.2).
 */
export function defaultClientPrefix(client: ClientId): string {
  return `clients/${client}/`;
}

/** Structural interface satisfied by `@seroni/partitions`'s `Partitions` instance. */
export interface PartitionRegistry {
  tables(): readonly string[];
}

/** Code-supplied dependencies and runtime options for building `Links` (contract §12). */
export interface BuildLinksOptions {
  /** The database containing `fw_document_links` (the default database instance). */
  readonly db: Db;
  /** The partition manager with `table()` (`fw_document_links`) registered. */
  readonly partitions: PartitionRegistry;
  /** The application's object stores. */
  readonly stores: ObjectStores;
  /** The rate-limiting middleware for the public route (e.g. `rateLimitMiddleware`). */
  readonly limit: HttpMiddleware;
  /** Optional: client-lifecycle active gate (`ClientGate`). */
  readonly clients?: ClientGate;
  /** Optional: custom language-only refusal HTML page renderer. */
  readonly refusalPage?: RefusalPageFn;
}

/** Handles returned when `documentLinksModule()` is registered on `App.declare(...)`. */
export interface DocumentLinksDeclared {
  readonly publicBaseUrl: SettingHandle<string, "optional">;
  readonly path: SettingHandle<string, "present">;
  readonly clientPrefix: ClientPrefixFn;
  build(boot: Boot, opts: BuildLinksOptions): Promise<Result<Links, StartupError>>;
}

export interface DocumentLinksModuleOptions {
  /**
   * Custom function mapping each `ClientId` to its object-store key prefix.
   * The returned prefix must end with `/` and must not be `"/"` alone.
   * Defaults to `defaultClientPrefix` (`clients/{client}/`).
   */
  readonly clientPrefix?: ClientPrefixFn;
}

async function probeStores(stores: ObjectStores): Promise<Map<string, boolean>> {
  const signs = new Map<string, boolean>();
  for (const name of stores.names()) {
    const store = stores.get(name);
    if (!store) continue;
    const res = await readUrl(store, "document-links/probe", {
      expiresMs: REDIRECT_EXPIRY_MS,
    });
    signs.set(name, res.ok || res.error.kind !== "unsupported");
  }
  return signs;
}

/**
 * Declares the `document-links` module: registers `DOCLINKS_MIGRATIONS` and declares
 * `document-links.public-base-url` and `document-links.path` (contract §12).
 */
export function documentLinksModule(
  opts?: DocumentLinksModuleOptions,
): Module<DocumentLinksDeclared> {
  const clientPrefix = opts?.clientPrefix ?? defaultClientPrefix;

  return {
    id: MODULE_ID,
    declare(d: Declarations): DocumentLinksDeclared {
      d.migrations(DOCLINKS_MIGRATIONS);
      const publicBaseUrl = d.setting(DocumentLinksSettings.PUBLIC_BASE_URL);
      const path = d.setting(DocumentLinksSettings.PATH);

      const declared: DocumentLinksDeclared = {
        publicBaseUrl,
        path,
        clientPrefix,
        build(boot: Boot, buildOpts: BuildLinksOptions): Promise<Result<Links, StartupError>> {
          return buildLinks(declared, boot, buildOpts);
        },
      };
      return declared;
    },
  };
}

/** Default `document-links` module using `defaultClientPrefix` (`clients/{client}/`). */
export const DocumentLinksModule: Module<DocumentLinksDeclared> = documentLinksModule();

const PROBE_CLIENT = ClientId.of("client-prefix-check");

async function buildLinks(
  declared: DocumentLinksDeclared,
  boot: Boot,
  // Partial: a caller that is not type-checked gets a start-up problem for what it left out.
  opts: Partial<BuildLinksOptions>,
): Promise<Result<Links, StartupError>> {
  const problems: StartupProblem[] = [];
  const add = (key: string, message: string): void => {
    problems.push({ module: MODULE_ID, key, message });
  };

  const isLocal = boot.appEnv === "local" || boot.appEnv === "test";

  let base = (boot.read(declared.publicBaseUrl) ?? "").trim();
  if (base.length === 0) {
    const authBase = boot.config.getRaw("auth.public-base-url");
    if (typeof authBase === "string" && authBase.trim().length > 0) {
      base = authBase.trim();
    }
  }

  if (base.length === 0) {
    add(
      "document-links.public-base-url",
      "no public base URL: set document-links.public-base-url (or auth.public-base-url), where readers reach the application",
    );
  } else {
    const baseErr = checkBaseUrl(base, isLocal);
    if (baseErr !== undefined) {
      add("document-links.public-base-url", baseErr);
    }
  }

  const routePath = boot.read(declared.path);
  if (!validPath(routePath)) {
    add(
      "document-links.path",
      "must be literal segments, starting with / and not ending with one, such as /document-links",
    );
  }

  if (!opts.limit) {
    add(
      MODULE_ID,
      "no rate limit: give a rate-limiting middleware (rateLimitMiddleware keyed by KeyResolvers.clientAddress(); the Redis limiter with more than one replica)",
    );
  }

  if (!opts.db) {
    add(MODULE_ID, `build needs the database ${TABLE_NAME} is in`);
  }

  const hasPartition = opts.partitions?.tables().includes(TABLE_NAME) ?? false;
  if (!hasPartition) {
    add(
      TABLE_NAME,
      `the table ${TABLE_NAME} is not registered with the partition manager: add doclinks.table() to buildPartitions, and build the partitions before this module`,
    );
  }

  if (!opts.stores) {
    add(MODULE_ID, "no object stores: give build the application's ObjectStores");
  }

  const samplePrefix = declared.clientPrefix(PROBE_CLIENT);
  if (!samplePrefix.endsWith("/") || samplePrefix === "/") {
    add(
      MODULE_ID,
      `the client prefix function must answer a prefix that ends with / ("clients/c1" is also a prefix of "clients/c10/..."); for a test client it answered "${samplePrefix}"`,
    );
  }

  let created: CounterFamily | undefined;
  let revoked: CounterFamily | undefined;
  let requests: CounterFamily | undefined;
  try {
    created = boot.metrics.counter(
      "fw_document_links_created_total",
      "Document links written.",
    );
  } catch (e: unknown) {
    add(MODULE_ID, e instanceof Error ? e.message : String(e));
  }
  try {
    revoked = boot.metrics.counter(
      "fw_document_links_revoked_total",
      "Document links revoked (rows).",
    );
  } catch (e: unknown) {
    add(MODULE_ID, e instanceof Error ? e.message : String(e));
  }
  try {
    requests = boot.metrics.counter(
      "fw_document_links_requests_total",
      "Requests of the document-link route, by outcome (redirected, refused, failed) and, for a refusal, its reason.",
      "outcome",
      "reason",
    );
  } catch (e: unknown) {
    add(MODULE_ID, e instanceof Error ? e.message : String(e));
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  const stores = opts.stores!;
  const signs = await probeStores(stores);

  const inner: LinksInner = {
    db: opts.db!,
    stores,
    signs,
    clock: boot.clock,
    ids: boot.ids,
    logger: boot.logger,
    base: linkBase(base, routePath),
    path: routePath,
    prefix: declared.clientPrefix,
    gate: opts.clients,
    page: opts.refusalPage,
    limit: opts.limit!,
    created: created!,
    revoked: revoked!,
    requests: requests!,
  };

  return ok(new Links(inner));
}

/**
 * Built document-links service: creates links (`newLink` / `create`), writes links inside a
 * caller-owned transaction (`write`), revokes links (`revoke`), and exposes HTTP routes (`routes`).
 */
export class Links {
  readonly #inner: LinksInner;
  readonly #routes: readonly Route[];

  /** @internal */
  constructor(inner: LinksInner) {
    this.#inner = inner;
    this.#routes = buildRoutes(inner);
  }

  /** Configured route base path (e.g. `"/document-links"`). */
  get path(): string {
    return this.#inner.path;
  }

  /**
   * Returns the unauthenticated HTTP routes (`GET {path}/:id` plus `405 Allow: GET` for all other
   * methods, including `HEAD` and `OPTIONS`) to mount in `compileApp` (contract §5).
   */
  routes(): readonly Route[] {
    return this.#routes;
  }

  /**
   * Creates a new document link for `ctx.client` without writing to the database (contract §4).
   * Add it to a use case `Plan` via `link.addTo(plan)`, or write it in a caller-owned transaction
   * via `links.write(tx, link)`.
   */
  newLink(
    ctx: Context,
    doc: Document,
    reference: string,
    opts: LinkOptions = {},
  ): Result<DocumentLink, InvalidLinkError> {
    if (ClientId.isPlatform(ctx.client)) {
      return err(invalidLinkError(InvalidLinkReason.NO_CLIENT, "client"));
    }
    if (!this.#inner.stores.get(doc.store)) {
      return err(invalidLinkError(InvalidLinkReason.UNKNOWN_STORE, "store"));
    }
    if (!this.#inner.signs.get(doc.store)) {
      return err(invalidLinkError(InvalidLinkReason.CANNOT_SIGN, "store"));
    }
    if (!checkKey(doc.key).ok) {
      return err(invalidLinkError(InvalidLinkReason.INVALID_KEY, "key"));
    }
    const requiredPrefix = this.#inner.prefix(ctx.client);
    if (!doc.key.startsWith(requiredPrefix)) {
      return err(invalidLinkError(InvalidLinkReason.KEY_OUTSIDE_CLIENT, "key"));
    }

    let downloadName: string | undefined;
    if (doc.downloadAs !== undefined && doc.downloadAs.length > 0) {
      if (!checkDownloadName(doc.downloadAs).ok) {
        return err(invalidLinkError(InvalidLinkReason.INVALID_DOWNLOAD_NAME, "download name"));
      }
      downloadName = doc.downloadAs;
    }

    if (!validReference(reference)) {
      return err(invalidLinkError(InvalidLinkReason.INVALID_REFERENCE, "reference"));
    }

    const expiryMs = opts.expiresMs ?? DEFAULT_EXPIRY_MS;
    if (!Number.isFinite(expiryMs) || expiryMs < MIN_EXPIRY_MS || expiryMs > MAX_EXPIRY_MS) {
      return err(invalidLinkError(InvalidLinkReason.INVALID_EXPIRY, "expiry"));
    }

    if (opts.maxUses !== undefined) {
      if (!Number.isInteger(opts.maxUses) || opts.maxUses < 1 || opts.maxUses > MAX_USES_LIMIT) {
        return err(invalidLinkError(InvalidLinkReason.INVALID_MAX_USES, "use limit"));
      }
    }

    const secret = new Uint8Array(randomBytes(SECRET_BYTES));
    const tokenHash = hashSecret(secret);
    const id = this.#inner.ids.next(ID_PREFIX);
    const url = buildLinkUrl(this.#inner.base, id, secret);
    secret.fill(0);

    const createdAt = this.#inner.clock.now();
    const expiresAt = instantFromMillis(instantToMillis(createdAt) + expiryMs);

    const row: LinkRow = {
      id,
      clientId: ctx.client,
      tokenHash,
      store: doc.store,
      objectKey: doc.key,
      downloadName,
      reference,
      createdAt,
      expiresAt,
      maxUses: opts.maxUses,
      principalId: ctx.principal?.id,
      correlationId: ctx.correlation,
    };

    return ok(new DocumentLink(this.#inner, ctx, url, row));
  }

  /** Alias for `newLink`. */
  create(
    ctx: Context,
    doc: Document,
    reference: string,
    opts?: LinkOptions,
  ): Result<DocumentLink, InvalidLinkError> {
    return this.newLink(ctx, doc, reference, opts);
  }

  /**
   * Writes `link` inside a caller-owned transaction `tx` (contract §4.1: for notification
   * receivers outside a use case). Refuses links made by another `Links` instance.
   */
  async write(tx: Tx, link: DocumentLink): Promise<Result<void, WriteLinkError>> {
    if (!link._belongsTo(this.#inner)) {
      return err(foreignLinkError());
    }
    const row = link._row();
    const res = await insertLinkRow(tx, row);
    if (!res.ok) {
      return err(databaseWriteLinkError(row.id, res.error));
    }
    reportLinkCreated(this.#inner, row);
    return ok(undefined);
  }

  /**
   * Creates a `RevokeStep` that revokes matching unrevoked links belonging to `ctx.client`
   * inside a use case's transaction (contract §7).
   */
  revoke(ctx: Context, which: Revocation): Result<RevokeStep, InvalidLinkError> {
    if (ClientId.isPlatform(ctx.client)) {
      return err(invalidLinkError(InvalidLinkReason.NO_CLIENT, "client"));
    }

    if (which.kind === "by-id") {
      if (!isValidId(which.id)) {
        return err(invalidLinkError(InvalidLinkReason.INVALID_ID, "id"));
      }
      return ok(
        new RevokeStep(this.#inner, ctx, {
          kind: "by-id",
          clientId: ctx.client,
          value: which.id,
          correlationId: ctx.correlation,
        }),
      );
    }

    if (!validReference(which.reference)) {
      return err(invalidLinkError(InvalidLinkReason.INVALID_REFERENCE, "reference"));
    }
    return ok(
      new RevokeStep(this.#inner, ctx, {
        kind: "by-reference",
        clientId: ctx.client,
        value: which.reference,
        correlationId: ctx.correlation,
      }),
    );
  }
}
