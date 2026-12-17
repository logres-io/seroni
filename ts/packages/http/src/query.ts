import { err, ok, type Result, type ServiceError } from "@seroni/core";
import { decodePercent } from "./router.ts";
import { validationError } from "./types.ts";

/** A query string's values by name, each in the order sent. */
export type QueryValues = ReadonlyMap<string, readonly string[]>;

/**
 * Decodes a raw query string, `+` as a space. Strict, unlike `URLSearchParams`: a malformed percent-escape or
 * bytes that are not UTF-8 are `400 VALIDATION`, never a replacement character.
 */
export function parseQuery(rawQuery: string): Result<QueryValues, ServiceError> {
  const out = new Map<string, string[]>();
  for (const pair of rawQuery.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    const name = decodePercent(eq < 0 ? pair : pair.slice(0, eq), true);
    const value = eq < 0 ? "" : decodePercent(pair.slice(eq + 1), true);
    if (name === undefined || value === undefined) {
      return err(validationError({ query: "INVALID_ENCODING: contains an invalid percent-escape" }));
    }
    const list = out.get(name);
    if (list === undefined) out.set(name, [value]);
    else list.push(value);
  }
  return ok(out);
}

/** The first value of each name. */
export function firstValues(values: QueryValues): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, list] of values) {
    if (name !== "__proto__") out[name] = list[0] ?? "";
  }
  return out;
}

/** The raw query of a request's URL, as it was sent. */
export function rawQueryOf(request: { readonly url: string }): string {
  const at = request.url.indexOf("?");
  if (at < 0) return "";
  const end = request.url.indexOf("#", at);
  return end < 0 ? request.url.slice(at + 1) : request.url.slice(at + 1, end);
}
