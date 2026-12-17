import { formatRfc3339, instantFromMillis } from "@seroni/core";

/** An instant in epoch milliseconds as RFC 3339, for a timestamptz parameter or a wire value. */
export function formatMs(ms: number): string {
  return formatRfc3339(instantFromMillis(ms));
}
