import { err, ok, type ClientId, type Result } from "@seroni/core";
import type { Db, Tx } from "@seroni/db";
import { dbClientSettingsError, type ClientSettingsError } from "./errors.ts";
import { ClientSettingsRepository } from "./repository.ts";
import type { ClientSetting } from "./setting.ts";
import { ClientSettings } from "./settings.ts";

/**
 * Read-side store for per-client settings (contract section 4).
 *
 * Reads straight from PostgreSQL without a cache; applications reading a setting
 * on a hot path own their own caching.
 */
export class ClientSettingsStore {
  readonly #db: Db | Tx;
  readonly #repository: ClientSettingsRepository;

  constructor(db: Db | Tx, repository: ClientSettingsRepository = new ClientSettingsRepository()) {
    this.#db = db;
    this.#repository = repository;
  }

  /**
   * Loads `client`'s current settings aggregate (empty when no row exists yet).
   */
  async load(client: ClientId): Promise<Result<ClientSettings, ClientSettingsError>> {
    const res = await this.#repository.find(this.#db, client, client);
    if (!res.ok) {
      return err(dbClientSettingsError(res.error));
    }
    if (!res.value) {
      return ok(ClientSettings.empty(client));
    }
    return ok(res.value.value);
  }

  /**
   * Reads one typed setting for `client`, returning the code default when the client
   * has no row, no entry for the key, or a stored JSON `null`.
   *
   * Fails with a `decode` error naming both key and client when a stored value cannot decode.
   */
  async get<T>(
    client: ClientId,
    setting: ClientSetting<T>,
  ): Promise<Result<T, ClientSettingsError>> {
    const loaded = await this.load(client);
    if (!loaded.ok) {
      return loaded;
    }
    return loaded.value.get(setting);
  }
}

/**
 * Creates a `ClientSettingsStore` reading directly from `db`.
 */
export function createClientSettingsStore(
  db: Db | Tx,
  repository: ClientSettingsRepository = new ClientSettingsRepository(),
): ClientSettingsStore {
  return new ClientSettingsStore(db, repository);
}
