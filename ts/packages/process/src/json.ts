import type { Result } from "@seroni/core";
import { parseJsonNoDuplicateKeys } from "@seroni/logres";

/** Strict JSON: an object with a repeated key is refused, as in the dispatch receiver. */
export function parseJsonText(text: string): Result<unknown, string> {
  return parseJsonNoDuplicateKeys(text);
}
