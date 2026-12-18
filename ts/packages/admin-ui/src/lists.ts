import type { CursorPagerProps } from "@seroni/kit";
import type { Translate } from "./kernel.ts";

/** Encodes pairs as a query string, the keys in order (as Go's `url.Values.Encode`), each key's values in the order given. */
export function encodeQuery(pairs: Iterable<readonly [string, string]>): string {
  const sorted = [...pairs].map((p, i) => ({ p, i })).sort((a, b) => (a.p[0] < b.p[0] ? -1 : a.p[0] > b.p[0] ? 1 : a.i - b.i));
  const out = new URLSearchParams();
  for (const { p } of sorted) out.append(p[0], p[1]);
  return out.toString();
}

/** A list page's filters as they came in the query string, and the cursor (Go `listQuery`). */
export class ListQuery {
  /** The page's own path (a section's path). */
  readonly path: string;
  /** The active filters only, in the order the page names them. */
  readonly filters: Map<string, string>;
  /** The cursor of the page asked for; `""` for the first. */
  readonly after: string;

  constructor(path: string, filters: Map<string, string>, after: string) {
    this.path = path;
    this.filters = filters;
    this.after = after;
  }

  /** The value of a filter, `""` when it is not active. */
  get(name: string): string {
    return this.filters.get(name) ?? "";
  }

  /** The page's address with the filters and, when given, a cursor. */
  url(after = ""): string {
    const pairs: [string, string][] = [...this.filters];
    if (after !== "") pairs.push(["after", after]);
    const enc = encodeQuery(pairs);
    return enc === "" ? this.path : `${this.path}?${enc}`;
  }

  /** The page without filters, when a filter is active; `""` otherwise. */
  clearHref(): string {
    return this.filters.size === 0 ? "" : this.path;
  }

  /** The cursor pager's links for a page that answered `next`. */
  pager(next: string): CursorPagerProps {
    return {
      id: "admin-pager",
      linkAttrs: { "data-on:click__prevent": "@get(el.href)" },
      ...(this.after !== "" ? { newestHref: this.url("") } : {}),
      ...(next !== "" ? { olderHref: this.url(next) } : {}),
    };
  }
}

/** Reads a list page's query: the named filters (trimmed; blank ones are not active) and the cursor. */
export function readList(req: Request, path: string, ...names: readonly string[]): ListQuery {
  const params = new URL(req.url).searchParams;
  const filters = new Map<string, string>();
  for (const n of names) {
    const v = (params.get(n) ?? "").trim();
    if (v !== "") filters.set(n, v);
  }
  return new ListQuery(path, filters, params.get("after") ?? "");
}

/** The request's path and query without Datastar's own parameter. */
export function cleanUri(req: Request): string {
  const u = new URL(req.url);
  const pairs: [string, string][] = [];
  for (const [k, v] of u.searchParams) if (k !== "datastar") pairs.push([k, v]);
  const enc = encodeQuery(pairs);
  return enc === "" ? u.pathname : `${u.pathname}?${enc}`;
}

const PATH_SEGMENT_KEEP = new Set([..."$&+:=@-_.~"].map((c) => c.charCodeAt(0)));

/**
 * Go `url.PathEscape`: one path segment, the same bytes Go and the other languages write. Letters, digits and
 * `-_.~$&+:=@` are kept; every other UTF-8 byte (`/`, `;`, `,`, `?`, space, `!*'()` among them) is `%XX` in upper
 * case. `encodeURIComponent` differs both ways (it escapes `:` and `@`, and keeps `!*'()`).
 */
export function pathEscape(segment: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(segment.toWellFormed())) {
    const alnum = (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
    out += alnum || PATH_SEGMENT_KEEP.has(b) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** A record's own route: the list's path and the record's id as one path segment ({@link pathEscape}, Go's). */
export function recordHref(path: string, recordId: string): string {
  return `${path}/${pathEscape(recordId)}`;
}

/** A record id made safe for an element id: every byte outside `[A-Za-z0-9_-]` becomes `-`. */
export function rowId(recordId: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(recordId)) {
    const ok = (b >= 0x61 && b <= 0x7a) || (b >= 0x41 && b <= 0x5a) || (b >= 0x30 && b <= 0x39) || b === 0x5f || b === 0x2d;
    out += ok ? String.fromCharCode(b) : "-";
  }
  return out;
}

/** The pager's summary: how many rows the page shows. */
export function withSummary(t: Translate, p: CursorPagerProps, rows: number): CursorPagerProps {
  return { ...p, summary: t("admin.pager.rows", { count: rows }) };
}
