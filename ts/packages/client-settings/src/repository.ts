import { err, ok, type ClientId, type Context, type Result } from "@seroni/core";
import type { Db, DbError, Tx } from "@seroni/db";
import {
  freshFor,
  loaded,
  mapLoaded,
  save,
  type DomainEvent,
  type Fresh,
  type Loaded,
  type Plan,
  type Repository,
  type VersionCheck,
} from "@seroni/usecase";
import { splitJsonObject } from "./raw-json.ts";
import { ClientSettings, type ClientSettingsId } from "./settings.ts";

const SELECT_ROW_SQL =
  "SELECT version, settings::text AS settings_text FROM fw_client_settings WHERE client_id = $1";
const INSERT_ROW_SQL =
  "INSERT INTO fw_client_settings (client_id, version, settings) VALUES ($1, 1, $2::text::jsonb)";
const UPDATE_ROW_SQL =
  "UPDATE fw_client_settings SET version = $1, settings = $2::text::jsonb WHERE client_id = $3 AND version = $4";
const DELETE_ROW_SQL =
  "DELETE FROM fw_client_settings WHERE client_id = $1 AND version = $2";

/**
 * A client's settings as loaded for a use case: either the stored row (`found: true`,
 * `version >= 1`) or an empty version-0 aggregate (`found: false`, `version: 0`).
 */
export interface CurrentClientSettings {
  readonly settings: ClientSettings;
  readonly version: number;
  readonly found: boolean;
  readonly loaded?: Loaded<ClientSettings>;
}

/**
 * PostgreSQL repository for `ClientSettings` over `fw_client_settings`.
 *
 * Implements `@seroni/usecase`'s `Repository<ClientSettings, ClientSettingsId | string>`:
 * - `find` returns `undefined` when `id !== client` or when no row exists.
 * - `forClient` returns the stored row or an empty version-0 aggregate.
 * - `insert` stores version 1 (a concurrent first write fails with `unique-violation`).
 * - `update` and `delete` are optimistic-lock version-checked and return affected row count.
 */
export class ClientSettingsRepository
  implements Repository<ClientSettings, ClientSettingsId | string>
{
  readonly entityType = "ClientSettings";

  /**
   * Reads `client`'s settings row; returns `undefined` if `id !== client` or no row exists.
   */
  async find(
    db: Db | Tx,
    client: ClientId,
    id: ClientSettingsId | string,
  ): Promise<Result<Loaded<ClientSettings> | undefined, DbError>> {
    if (id !== client) {
      return ok(undefined);
    }
    const res = await db.query(SELECT_ROW_SQL, [client]);
    if (!res.ok) {
      return res;
    }
    const row = res.value.rows[0];
    if (!row) {
      return ok(undefined);
    }
    const versionRaw = row["version"];
    const version =
      typeof versionRaw === "number"
        ? versionRaw
        : typeof versionRaw === "bigint"
          ? Number(versionRaw)
          : typeof versionRaw === "string"
            ? Number(versionRaw)
            : Number.NaN;
    if (!Number.isSafeInteger(version) || version < 1) {
      return err({
        kind: "other",
        message: `client settings of ${client}: invalid stored version ${String(versionRaw)}`,
      });
    }
    const settingsText = row["settings_text"];
    if (typeof settingsText !== "string") {
      return err({
        kind: "other",
        message: `client settings of ${client}: expected settings::text string`,
      });
    }
    const parsed = splitJsonObject(settingsText);
    if (!parsed.ok) {
      return err({
        kind: "other",
        message: `client settings of ${client}: stored JSON is not an object: ${parsed.error}`,
      });
    }
    return ok(loaded(client, version, ClientSettings.fromRawMap(client, parsed.value)));
  }

  /**
   * Loads `client`'s current settings, or an empty version-0 aggregate when no row exists yet.
   */
  async forClient(
    db: Db | Tx,
    client: ClientId,
  ): Promise<Result<CurrentClientSettings, DbError>> {
    const found = await this.find(db, client, client);
    if (!found.ok) {
      return found;
    }
    if (!found.value) {
      return ok({
        settings: ClientSettings.empty(client),
        version: 0,
        found: false,
      });
    }
    return ok({
      settings: found.value.value,
      version: found.value.version,
      found: true,
      loaded: found.value,
    });
  }

  /**
   * Builds the `Fresh` (insert at version 1) or `Loaded` (version-checked update) persistence
   * wrapper for `changed` derived from `current`.
   *
   * If `changed` belongs to another client than `ctx.client`, returns a `Loaded` wrapper stamped
   * with `changed.client` so `UseCaseRunner` refuses the write with `CROSS_CLIENT_WRITE`.
   */
  toWrite(
    ctx: Context,
    current: CurrentClientSettings,
    changed: ClientSettings,
  ): Fresh<ClientSettings> | Loaded<ClientSettings> {
    if (current.found && current.loaded !== undefined && current.loaded.client === changed.client) {
      return mapLoaded(current.loaded, () => changed);
    }
    if (!current.found && changed.client === ctx.client && current.settings.client === ctx.client) {
      return freshFor(ctx, changed);
    }
    // Cross-client aggregate: carry `changed.client` so UseCaseRunner enforces CROSS_CLIENT_WRITE.
    return loaded(changed.client, current.version >= 1 ? current.version : 1, changed);
  }

  /**
   * Convenience helper creating a `Plan<E>` that saves `changed` (insert if version 0,
   * else version-checked update) alongside `event`.
   */
  savePlan<E extends DomainEvent>(
    ctx: Context,
    current: CurrentClientSettings,
    changed: ClientSettings,
    event: E,
  ): Plan<E> {
    return save(this.toWrite(ctx, current, changed), this, event);
  }

  /**
   * Inserts a client's first settings row at version 1.
   * A concurrent first write fails with `DbError` `kind: "unique-violation"`.
   */
  async insert(
    tx: Tx,
    client: ClientId,
    aggregate: ClientSettings,
  ): Promise<Result<void, DbError>> {
    if (aggregate.client !== client) {
      return err({
        kind: "other",
        message: "client settings aggregate does not belong to context client",
      });
    }
    const res = await tx.execute(INSERT_ROW_SQL, [client, aggregate.toJsonText()]);
    if (!res.ok) {
      return res;
    }
    return ok(undefined);
  }

  /**
   * Updates a client's settings row, matching `check.expected` and writing `check.next`.
   */
  async update(
    tx: Tx,
    client: ClientId,
    aggregate: ClientSettings,
    check: VersionCheck,
  ): Promise<Result<number, DbError>> {
    if (aggregate.client !== client) {
      return err({
        kind: "other",
        message: "client settings aggregate does not belong to context client",
      });
    }
    return tx.execute(UPDATE_ROW_SQL, [
      check.next,
      aggregate.toJsonText(),
      client,
      check.expected,
    ]);
  }

  /**
   * Deletes a client's settings row, matching `check.expected`.
   */
  async delete(
    tx: Tx,
    client: ClientId,
    aggregate: ClientSettings,
    check: VersionCheck,
  ): Promise<Result<number, DbError>> {
    if (aggregate.client !== client) {
      return err({
        kind: "other",
        message: "client settings aggregate does not belong to context client",
      });
    }
    return tx.execute(DELETE_ROW_SQL, [client, check.expected]);
  }
}
