import { err, ok, type Result } from "@seroni/core";
import type { SettingCodec } from "./codec.ts";
import {
  invalidDefaultError,
  invalidKeyError,
  type ClientSettingsError,
} from "./errors.ts";

/**
 * Valid setting key pattern (client-settings contract section 2):
 * lowercase ASCII letter followed by up to 99 `[a-z0-9._-]` characters.
 */
export const CLIENT_SETTING_KEY_PATTERN = /^[a-z][a-z0-9._-]{0,99}$/;

/**
 * Reports whether `key` satisfies `^[a-z][a-z0-9._-]{0,99}$`.
 */
export function isValidSettingKey(key: string): boolean {
  return CLIENT_SETTING_KEY_PATTERN.test(key);
}

/**
 * Validation rule for a per-client setting.
 * Returns `undefined` / `null` / `""` when acceptable, or a human-safe refusal message.
 */
export type SettingRule<T> = (value: T) => string | undefined | null;

function normalizeProblem(result: string | undefined | null): string | undefined {
  if (result === undefined || result === null || result.length === 0) {
    return undefined;
  }
  return result;
}

/**
 * Typed declaration of one per-client setting in code (contract section 2):
 * key, runtime JSON codec, non-null default value, and optional validation rule.
 */
export class ClientSetting<T> {
  readonly key: string;
  readonly codec: SettingCodec<T>;
  readonly defaultValue: T;
  readonly #rule: SettingRule<T> | undefined;

  constructor(
    key: string,
    codec: SettingCodec<T>,
    defaultValue: T,
    rule?: SettingRule<T>,
  ) {
    this.key = key;
    this.codec = codec;
    this.defaultValue = defaultValue;
    this.#rule = rule;
    Object.freeze(this);
  }

  /**
   * Runs the setting's validation rule alone (for example in a use case's `validate` phase).
   * Returns `undefined` when acceptable or when no rule is attached; otherwise the refusal message.
   */
  check(value: T): string | undefined {
    if (this.#rule === undefined) {
      return undefined;
    }
    return normalizeProblem(this.#rule(value));
  }

  /**
   * Returns a copy of this setting with `rule` attached.
   * Fails with `invalid-default` if the default value violates `rule`.
   */
  withRule(rule: SettingRule<T>): Result<ClientSetting<T>, ClientSettingsError> {
    const problem = normalizeProblem(rule(this.defaultValue));
    if (problem !== undefined) {
      return err(invalidDefaultError(this.key, `default breaks its own rule: ${problem}`));
    }
    return ok(new ClientSetting<T>(this.key, this.codec, this.defaultValue, rule));
  }

  /**
   * Convenience wrapper around `withRule` for static module-level declarations.
   * Throws if the default value breaks `rule`.
   */
  mustWithRule(rule: SettingRule<T>): ClientSetting<T> {
    const res = this.withRule(rule);
    if (!res.ok) {
      throw new Error(res.error.message);
    }
    return res.value;
  }
}

/**
 * Declares a typed per-client setting with a validated key, runtime codec, non-null default,
 * and optional validation rule.
 */
export function defineSetting<T>(
  key: string,
  codec: SettingCodec<T>,
  defaultValue: T,
  rule?: SettingRule<T>,
): Result<ClientSetting<T>, ClientSettingsError> {
  if (!isValidSettingKey(key)) {
    return err(invalidKeyError(key));
  }
  if (defaultValue === null || defaultValue === undefined) {
    return err(invalidDefaultError(key, "default value is required and must not be null"));
  }
  const encoded = codec.encode(defaultValue);
  if (!encoded.ok) {
    return err(invalidDefaultError(key, `default cannot be encoded as JSON: ${encoded.error}`));
  }
  if (rule !== undefined) {
    const problem = normalizeProblem(rule(defaultValue));
    if (problem !== undefined) {
      return err(invalidDefaultError(key, `default breaks its own rule: ${problem}`));
    }
  }
  return ok(new ClientSetting<T>(key, codec, defaultValue, rule));
}

/**
 * Convenience wrapper around `defineSetting` for static module-level declarations.
 * Throws on an invalid key, non-encodable default, or default breaking its own rule.
 */
export function mustDefineSetting<T>(
  key: string,
  codec: SettingCodec<T>,
  defaultValue: T,
  rule?: SettingRule<T>,
): ClientSetting<T> {
  const res = defineSetting(key, codec, defaultValue, rule);
  if (!res.ok) {
    throw new Error(res.error.message);
  }
  return res.value;
}
