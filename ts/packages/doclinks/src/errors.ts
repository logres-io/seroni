import type { DbError } from "@seroni/db";
import type { InvalidLinkReason } from "./constants.ts";

/**
 * Refusal of a link creation or revocation request (contract §§4.2, 19).
 * Names the offending field and reason, never the rejected value.
 */
export interface InvalidLinkError {
  readonly kind: "invalid-link";
  readonly reason: InvalidLinkReason;
  readonly field: string;
  readonly message: string;
}

export function invalidLinkError(reason: InvalidLinkReason, field: string): InvalidLinkError {
  return {
    kind: "invalid-link",
    reason,
    field,
    message: `doclinks: the ${field} is refused (${reason})`,
  };
}

/** Errors returned by `Links.write` when writing a link in a caller-owned transaction. */
export type WriteLinkError =
  | {
      readonly kind: "foreign-link";
      readonly message: string;
    }
  | {
      readonly kind: "database";
      readonly id: string;
      readonly dbError: DbError;
      readonly message: string;
    };

export function foreignLinkError(): WriteLinkError {
  return {
    kind: "foreign-link",
    message: "doclinks: the link was made by another Links",
  };
}

export function databaseWriteLinkError(id: string, dbError: DbError): WriteLinkError {
  return {
    kind: "database",
    id,
    dbError,
    message: `doclinks: writing link ${id}: ${dbError.message}`,
  };
}
