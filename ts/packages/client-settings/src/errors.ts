import type { ClientId } from "@seroni/core";
import type { DbError } from "@seroni/db";

export type ClientSettingsError =
  | {
      readonly kind: "invalid-key";
      readonly key: string;
      readonly message: string;
    }
  | {
      readonly kind: "invalid-default";
      readonly key: string;
      readonly reason: string;
      readonly message: string;
    }
  | {
      readonly kind: "rule-refused";
      readonly key: string;
      readonly problem: string;
      readonly message: string;
    }
  | {
      readonly kind: "decode";
      readonly key: string;
      readonly client: ClientId;
      readonly reason: string;
      readonly message: string;
    }
  | {
      readonly kind: "encode";
      readonly key: string;
      readonly reason: string;
      readonly message: string;
    }
  | {
      readonly kind: "db";
      readonly dbError: DbError;
      readonly message: string;
    };

export function invalidKeyError(key: string): ClientSettingsError {
  return {
    kind: "invalid-key",
    key,
    message: `invalid client setting key ${JSON.stringify(key)}: must match [a-z][a-z0-9._-]{0,99}`,
  };
}

export function invalidDefaultError(key: string, reason: string): ClientSettingsError {
  return {
    kind: "invalid-default",
    key,
    reason,
    message: `the default of client setting ${key} is invalid: ${reason}`,
  };
}

export function ruleRefusedError(key: string, problem: string): ClientSettingsError {
  return {
    kind: "rule-refused",
    key,
    problem,
    message: `client setting ${key}: ${problem}`,
  };
}

export function decodeSettingError(
  key: string,
  client: ClientId,
  typeName: string,
  reason: string,
): ClientSettingsError {
  return {
    kind: "decode",
    key,
    client,
    reason,
    message: `the stored value of client setting ${key} for client ${client} does not decode as ${typeName}: ${reason}`,
  };
}

export function encodeSettingError(key: string, reason: string): ClientSettingsError {
  return {
    kind: "encode",
    key,
    reason,
    message: `client setting ${key}: value cannot be encoded as JSON: ${reason}`,
  };
}

export function dbClientSettingsError(dbError: DbError): ClientSettingsError {
  return {
    kind: "db",
    dbError,
    message: dbError.message,
  };
}

const ERROR_KINDS = new Set<string>([
  "invalid-key",
  "invalid-default",
  "rule-refused",
  "decode",
  "encode",
  "db",
]);

export function isClientSettingsError(value: unknown): value is ClientSettingsError {
  return (
    typeof value === "object" &&
    value !== null &&
    "kind" in value &&
    typeof (value as { kind: unknown }).kind === "string" &&
    ERROR_KINDS.has((value as { kind: string }).kind) &&
    "message" in value &&
    typeof (value as { message: unknown }).message === "string"
  );
}

export function isDecodeError(
  error: ClientSettingsError,
): error is Extract<ClientSettingsError, { readonly kind: "decode" }> {
  return error.kind === "decode";
}

export function isRuleRefusedError(
  error: ClientSettingsError,
): error is Extract<ClientSettingsError, { readonly kind: "rule-refused" }> {
  return error.kind === "rule-refused";
}
