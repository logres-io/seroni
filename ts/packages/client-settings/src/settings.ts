import { err, ok, type ClientId, type Result } from "@seroni/core";
import {
  decodeSettingError,
  encodeSettingError,
  ruleRefusedError,
  type ClientSettingsError,
} from "./errors.ts";
import { assembleJsonObject, isJsonNull, validateRawJson } from "./raw-json.ts";
import type { ClientSetting } from "./setting.ts";

/**
 * Aggregate identifier of `ClientSettings`: the client's code (`ClientId`).
 */
export type ClientSettingsId = ClientId;

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  return structuredClone(value);
}

/**
 * Immutable per-client settings aggregate (`id` = client id, contract section 3).
 *
 * Holds a map from setting key to its exact stored JSON value slice.
 * `with` and `without` return modified immutable copies without mutating `this`.
 */
export class ClientSettings {
  readonly client: ClientId;
  readonly id: ClientSettingsId;
  readonly #values: ReadonlyMap<string, string>;

  private constructor(client: ClientId, values: ReadonlyMap<string, string>) {
    this.client = client;
    this.id = client;
    this.#values = values;
    Object.freeze(this);
  }

  /** Returns an empty settings aggregate for `client` (every default applies). */
  static empty(client: ClientId): ClientSettings {
    return new ClientSettings(client, new Map());
  }

  /**
   * Constructs an aggregate from an already-loaded map of `key -> rawJsonValue`.
   * Defensively copies the map so external mutations cannot affect this aggregate.
   */
  static fromRawMap(
    client: ClientId,
    rawValues: ReadonlyMap<string, string>,
  ): ClientSettings {
    return new ClientSettings(client, new Map(rawValues));
  }

  /** Reports whether this client has an explicit stored entry for `setting`. */
  isSet<T>(setting: ClientSetting<T>): boolean {
    return this.#values.has(setting.key);
  }

  /** Sorted list of keys currently present in this aggregate. */
  keys(): readonly string[] {
    return Array.from(this.#values.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** Defensive copy of the `key -> rawJsonValue` map. */
  rawValues(): ReadonlyMap<string, string> {
    return new Map(this.#values);
  }

  /**
   * Reads `setting` from this aggregate, returning the code default when absent or JSON `null`.
   * Fails with `decode` error naming both the key and the client when a stored value does not decode.
   */
  get<T>(setting: ClientSetting<T>): Result<T, ClientSettingsError> {
    const raw = this.#values.get(setting.key);
    if (raw === undefined || isJsonNull(raw)) {
      return ok(cloneValue(setting.defaultValue));
    }
    const decoded = setting.codec.decode(raw);
    if (!decoded.ok) {
      return err(
        decodeSettingError(setting.key, this.client, setting.codec.name, decoded.error),
      );
    }
    return ok(decoded.value);
  }

  /**
   * Returns a modified copy with `setting` set to `value`, after checking its rule.
   * Fails with `rule-refused` (`"client setting <key>: <message>"`) when the rule rejects `value`,
   * or `encode` if the value cannot be serialized as JSON.
   */
  with<T>(
    setting: ClientSetting<T>,
    value: T,
  ): Result<ClientSettings, ClientSettingsError> {
    if (value === null || value === undefined) {
      return err(encodeSettingError(setting.key, "value must not be null or undefined; use without() to clear"));
    }
    const problem = setting.check(value);
    if (problem !== undefined) {
      return err(ruleRefusedError(setting.key, problem));
    }
    const encoded = setting.codec.encode(value);
    if (!encoded.ok) {
      return err(encodeSettingError(setting.key, encoded.error));
    }
    const validated = validateRawJson(encoded.value);
    if (!validated.ok) {
      return err(encodeSettingError(setting.key, `codec produced invalid JSON: ${validated.error}`));
    }
    const next = new Map(this.#values);
    next.set(setting.key, validated.value);
    return ok(new ClientSettings(this.client, next));
  }

  /**
   * Returns a modified copy with `setting` removed so the default applies again.
   */
  without<T>(setting: ClientSetting<T>): ClientSettings {
    const next = new Map(this.#values);
    next.delete(setting.key);
    return new ClientSettings(this.client, next);
  }

  /** Serializes the stored map as a deterministic JSON object string (preserving 64-bit integers). */
  toJsonText(): string {
    return assembleJsonObject(this.#values);
  }

  /** Parses the stored map as a plain JSON object (for standard JSON inspection). */
  toJsonObject(): Readonly<Record<string, unknown>> {
    return JSON.parse(this.toJsonText()) as Record<string, unknown>;
  }
}
