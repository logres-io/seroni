/**
 * Error types for usage metering, advisory quota checks, and HTTP refusal mapping.
 */

import type { ServiceError } from "@seroni/core";
import type { DbError } from "@seroni/db";
import { internalUseCaseError, type UseCaseError } from "@seroni/usecase";

/** Error code returned on HTTP `429` when a quota is exceeded. */
export const CODE_QUOTA_EXCEEDED = "QUOTA_EXCEEDED" as const;

/** Error code returned on HTTP `503` when the quota check is unavailable and refused. */
export const CODE_UNAVAILABLE = "UNAVAILABLE" as const;

/** Errors returned by `Meters` operations (recording, checking, or reading outbox rows). */
export type MeteringError =
  | {
      readonly kind: "platform-client";
      readonly code: "CLIENT_INVALID";
      readonly message: string;
    }
  | {
      readonly kind: "undeclared-meter";
      readonly code: "METER_UNDECLARED";
      readonly meter: string;
      readonly message: string;
    }
  | {
      readonly kind: "invalid-quantity";
      readonly code: "QUANTITY_INVALID";
      readonly meter: string;
      readonly quantity: number;
      readonly min: number;
      readonly max: number;
      readonly message: string;
    }
  | {
      readonly kind: "invalid-reference";
      readonly code: "REFERENCE_INVALID";
      readonly reason: string;
      readonly message: string;
    }
  | {
      readonly kind: "invalid-correlation-id";
      readonly code: "CORRELATION_INVALID";
      readonly length: number;
      readonly max: number;
      readonly message: string;
    }
  | {
      readonly kind: "invalid-when-unavailable";
      readonly code: "INVALID_WHEN_UNAVAILABLE";
      readonly message: string;
    }
  | {
      readonly kind: "serialization";
      readonly code: "SERIALIZATION";
      readonly message: string;
    }
  | {
      readonly kind: "database";
      readonly code: "DATABASE";
      readonly message: string;
      readonly cause?: DbError;
    };

/** Errors returned by `MeteringPlatform.check`. */
export type PlatformCheckError =
  | {
      /**
       * The platform refused the check request (HTTP 4xx: e.g. `METER_NOT_FOUND`,
       * `METER_NOT_OWNED`, `CLIENT_NOT_FOUND`, `CLIENT_FORBIDDEN`, `INVALID_CHECK`).
       * Indicates an application bug; treated as unavailable (decided by `WhenUnavailable`)
       * and logged at `ERROR`.
       */
      readonly kind: "refused";
      readonly status: number;
      readonly code: string;
      readonly message: string;
    }
  | {
      /**
       * The platform could not be reached, timed out, returned HTTP 5xx, or answered with an
       * unreadable payload. Treated as unavailable and logged at `WARN`.
       */
      readonly kind: "unavailable";
      readonly reason: string;
      readonly message: string;
    };

/**
 * HTTP refusal returned by `CheckAnswer.refusal()` for `exceeded` (`429 QUOTA_EXCEEDED`) or
 * `unavailable` (`503 UNAVAILABLE`). Extends {@link ServiceError} and carries `Retry-After`.
 */
export interface QuotaRefusalError extends ServiceError {
  readonly httpStatus: 429 | 503;
  readonly code: typeof CODE_QUOTA_EXCEEDED | typeof CODE_UNAVAILABLE;
  readonly retryAfterSeconds: number;
  readonly headers: Readonly<Record<string, string>>;
}

export function platformClientError(
  message = "metering: usage is always for a client, and the platform's own context (_platform) names none",
): MeteringError {
  return {
    kind: "platform-client",
    code: "CLIENT_INVALID",
    message,
  };
}

export function undeclaredMeterError(code: string): MeteringError {
  return {
    kind: "undeclared-meter",
    code: "METER_UNDECLARED",
    meter: code,
    message: `metering: the meter '${code}' was not declared with meteringModule`,
  };
}

export function invalidQuantityError(
  meter: string,
  quantity: number,
  min: number,
  max: number,
): MeteringError {
  return {
    kind: "invalid-quantity",
    code: "QUANTITY_INVALID",
    meter,
    quantity,
    min,
    max,
    message: `metering: a quantity on '${meter}' must be a whole number from ${min} to ${max}, not ${quantity}`,
  };
}

export function invalidReferenceError(reason: string): MeteringError {
  return {
    kind: "invalid-reference",
    code: "REFERENCE_INVALID",
    reason,
    message: `metering: invalid reference: ${reason}`,
  };
}

export function invalidCorrelationIdError(length: number, max: number): MeteringError {
  return {
    kind: "invalid-correlation-id",
    code: "CORRELATION_INVALID",
    length,
    max,
    message:
      length === 0
        ? "metering: the Context's correlation id must not be blank"
        : `metering: the Context's correlation id is ${length} characters; the platform takes at most ${max}`,
  };
}

export function invalidWhenUnavailableError(): MeteringError {
  return {
    kind: "invalid-when-unavailable",
    code: "INVALID_WHEN_UNAVAILABLE",
    message:
      "metering: check requires WhenUnavailable.ALLOW or WhenUnavailable.REFUSE: what happens when the platform cannot be asked is chosen at each check",
  };
}

export function serializationError(reason: string): MeteringError {
  return {
    kind: "serialization",
    code: "SERIALIZATION",
    message: `metering: failed to serialize usage payload: ${reason}`,
  };
}

export function databaseError(reason: string, cause?: DbError): MeteringError {
  return {
    kind: "database",
    code: "DATABASE",
    message: `metering: database error: ${reason}`,
    ...(cause !== undefined ? { cause } : {}),
  };
}

export function platformRefusedError(status: number, code: string): PlatformCheckError {
  return {
    kind: "refused",
    status,
    code,
    message: `the platform refused the usage check (HTTP ${status}): ${code}`,
  };
}

export function platformUnavailableError(reason: string): PlatformCheckError {
  return {
    kind: "unavailable",
    reason,
    message: `usage check unavailable: ${reason}`,
  };
}

/**
 * Maps a {@link MeteringError} raised inside a use case's `execute` phase to a
 * `@seroni/usecase` `INTERNAL / EXECUTE` {@link UseCaseError} (`docs/contracts/metering.md` section 15.2).
 */
export function toUseCaseError(error: MeteringError): UseCaseError {
  return internalUseCaseError("EXECUTE", error.message);
}
