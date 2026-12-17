import {
  ErrorKind,
  instantFromMillis,
  instantToMillis,
  serviceError,
  type Instant,
  type ServiceError,
} from "@seroni/core";
import type { ParsedSecretRef } from "@seroni/secrets";
import type { ProtectedValue } from "./value.ts";

/** Module id of the data-protection module (`docs/contracts/data-protection.md` §10). */
export const MODULE_ID = "protect";

/** Default per-client secret name holding a client's data-key ring. */
export const DEFAULT_KEY_NAME = "data-key";

/**
 * Number of days after key destruction during which backups or recoverable cloud secrets may still
 * hold a copy of the key (`docs/contracts/data-protection.md` §8, owner ruling 5).
 */
export const ERASURE_WAIT_DAYS = 30;

/** Duration in milliseconds of {@link ERASURE_WAIT_DAYS} (30 days). */
export const ERASURE_WAIT_MS = ERASURE_WAIT_DAYS * 24 * 60 * 60 * 1000;

/** Adds {@link ERASURE_WAIT_MS} (30 days) to an instant. */
export function addErasureWait(at: Instant): Instant {
  return instantFromMillis(instantToMillis(at) + ERASURE_WAIT_MS);
}

/** Formats a parsed secret reference back into canonical `name` or `store:name` form. */
export function formatKeyRef(ref: ParsedSecretRef): string {
  return ref.store !== null ? `${ref.store}:${ref.name}` : ref.name;
}

/**
 * Erasure metadata carried by an erased {@link OpenOutcome} and returned by `Protector.destroy`.
 * (`docs/contracts/data-protection.md` §8).
 */
export interface Erasure {
  /** Instant when the client's key was destroyed, when recorded in the erasure marker. */
  readonly at: Instant | null;
  /** Instant after which no copy of the key can remain (typically `at + 30 days`), when known. */
  readonly completeAfter: Instant | null;
  /** `true` when the key had already been destroyed before a `destroy` call. */
  readonly already: boolean;
}

export function unknownErasure(): Erasure {
  return Object.freeze({ at: null, completeAfter: null, already: false });
}

export function erasureFromOptionalAt(at: Instant | null): Erasure {
  if (at === null) return unknownErasure();
  return Object.freeze({
    at,
    completeAfter: addErasureWait(at),
    already: false,
  });
}

/** Outcome of `Protector.open`: either the decrypted value or an expected erasure. */
export type OpenOutcome =
  | { readonly kind: "opened"; readonly value: ProtectedValue }
  | { readonly kind: "erased"; readonly erasure: Erasure };

/** Result of `Protector.provision`. */
export interface Provisioned {
  /** Key id of the client's current key. */
  readonly keyId: string;
  /** `true` when this call created the key, `false` when the client already had one. */
  readonly created: boolean;
}

export type ProtectErrorKind =
  | "no-key"
  | "erased"
  | "unavailable"
  | "malformed"
  | "invalid-argument"
  | "unknown-field"
  | "not-text"
  | "read-only";

/**
 * Typed operational and programming errors returned by data-protection operations
 * (`docs/contracts/data-protection.md` §10). Error messages never contain plaintext, ciphertext,
 * or key material.
 */
export type ProtectError =
  | {
      readonly kind: "no-key";
      readonly code: "NO_KEY";
      readonly client: string;
      readonly secret: string;
      readonly message: string;
    }
  | {
      readonly kind: "erased";
      readonly code: "ERASED";
      readonly client: string;
      readonly message: string;
    }
  | {
      readonly kind: "unavailable";
      readonly code: "UNAVAILABLE";
      readonly client: string;
      readonly reason: string;
      readonly message: string;
    }
  | {
      readonly kind: "malformed";
      readonly code: "MALFORMED";
      readonly client: string;
      readonly field: string;
      readonly reason: string;
      readonly message: string;
    }
  | {
      readonly kind: "invalid-argument";
      readonly code: "INVALID_ARGUMENT";
      readonly message: string;
    }
  | {
      readonly kind: "unknown-field";
      readonly code: "UNKNOWN_FIELD";
      readonly field: string;
      readonly message: string;
    }
  | {
      readonly kind: "not-text";
      readonly code: "NOT_TEXT";
      readonly field: string;
      readonly message: string;
    }
  | {
      readonly kind: "read-only";
      readonly code: "READ_ONLY";
      readonly client: string;
      readonly secret: string;
      readonly message: string;
    };

export function isUnavailableError(error: ProtectError): boolean {
  return error.kind === "unavailable";
}

/**
 * Maps a {@link ProtectError} to a caller-safe `@seroni/core` {@link ServiceError}.
 * Never includes plaintext, ciphertext, or key material.
 */
export function protectErrorToServiceError(error: ProtectError): ServiceError {
  switch (error.kind) {
    case "unavailable":
      return serviceError(503, "DATA_PROTECTION_UNAVAILABLE", error.message, {
        client: error.client,
      });
    case "no-key":
      return serviceError(503, "NO_KEY", error.message, {
        client: error.client,
      });
    case "erased":
      return serviceError(410, "ERASED", error.message, { client: error.client }, {
        kind: ErrorKind.BUSINESS_RULE,
      });
    case "malformed":
      return serviceError(
        500,
        "PROTECTED_DATA_MALFORMED",
        error.message,
        { client: error.client, field: error.field },
        { kind: ErrorKind.INTERNAL },
      );
    case "invalid-argument":
    case "not-text":
      return serviceError(400, error.code, error.message, {}, { kind: ErrorKind.VALIDATION });
    case "unknown-field":
    case "read-only":
      return serviceError(500, error.code, error.message, {}, { kind: ErrorKind.INTERNAL });
  }
}
