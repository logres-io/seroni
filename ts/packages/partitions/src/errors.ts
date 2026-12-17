import { ErrorKind, type ServiceError } from "@seroni/core";

export const PartitionErrorReason = {
  TABLE_NOT_DECLARED: "TABLE_NOT_DECLARED",
  RANGE_INVALID: "RANGE_INVALID",
  RANGE_TOO_LARGE: "RANGE_TOO_LARGE",
  DETACHED_LEFTOVER: "DETACHED_LEFTOVER",
  PASS_RUNNING: "PASS_RUNNING",
  DATABASE_ERROR: "DATABASE_ERROR",
  LOCK_ERROR: "LOCK_ERROR",
  ARCHIVE_ERROR: "ARCHIVE_ERROR",
  STEP_FAILED: "STEP_FAILED",
} as const;

export type PartitionErrorReason =
  (typeof PartitionErrorReason)[keyof typeof PartitionErrorReason];

export interface PartitionError extends ServiceError {
  readonly reason: PartitionErrorReason;
}

export function partitionError(
  reason: PartitionErrorReason,
  message: string,
  details: Readonly<Record<string, string>> = {},
): PartitionError {
  switch (reason) {
    case "TABLE_NOT_DECLARED":
      return {
        reason,
        httpStatus: 404,
        code: "PARTITION_TABLE_NOT_FOUND",
        message,
        details,
        kind: ErrorKind.NOT_FOUND,
      };
    case "RANGE_INVALID":
      return {
        reason,
        httpStatus: 400,
        code: "PARTITION_RANGE_INVALID",
        message,
        details,
        kind: ErrorKind.VALIDATION,
      };
    case "RANGE_TOO_LARGE":
      return {
        reason,
        httpStatus: 400,
        code: "PARTITION_RANGE_TOO_LARGE",
        message,
        details,
        kind: ErrorKind.VALIDATION,
      };
    case "DETACHED_LEFTOVER":
      return {
        reason,
        httpStatus: 409,
        code: "PARTITION_DETACHED_LEFTOVER",
        message,
        details,
        kind: ErrorKind.CONFLICT,
      };
    case "PASS_RUNNING":
      return {
        reason,
        httpStatus: 409,
        code: "PARTITION_PASS_RUNNING",
        message,
        details,
        kind: ErrorKind.CONFLICT,
      };
    case "DATABASE_ERROR":
      return {
        reason,
        httpStatus: 500,
        code: "PARTITION_DATABASE_ERROR",
        message,
        details,
        kind: ErrorKind.INTERNAL,
      };
    case "LOCK_ERROR":
      return {
        reason,
        httpStatus: 500,
        code: "PARTITION_LOCK_ERROR",
        message,
        details,
        kind: ErrorKind.INTERNAL,
      };
    case "ARCHIVE_ERROR":
      return {
        reason,
        httpStatus: 500,
        code: "PARTITION_ARCHIVE_ERROR",
        message,
        details,
        kind: ErrorKind.INTERNAL,
      };
    case "STEP_FAILED":
      return {
        reason,
        httpStatus: 500,
        code: "PARTITION_STEP_FAILED",
        message,
        details,
        kind: ErrorKind.INTERNAL,
      };
  }
}

export function isPartitionRefusal(error: PartitionError): boolean {
  return (
    error.reason === "TABLE_NOT_DECLARED" ||
    error.reason === "RANGE_INVALID" ||
    error.reason === "RANGE_TOO_LARGE" ||
    error.reason === "DETACHED_LEFTOVER" ||
    error.reason === "PASS_RUNNING"
  );
}
