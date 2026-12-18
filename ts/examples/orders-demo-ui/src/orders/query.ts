import { isStatus } from "./order.ts";

/** The page sizes the pager offers. */
export const PAGE_SIZES: readonly number[] = [5, 10, 25];

const SORTS: readonly string[] = ["customer", "status", "total", "created"];

/**
 * The list's state, read from the query string and written back into every link: search text, status filter,
 * sort, page and page size. Unknown values fall back to the defaults, so a link from anywhere renders.
 */
export interface Query {
  /** The search text, `""` for none. */
  readonly q: string;
  /** The status filter, `""` for none. */
  readonly status: string;
  /** `customer`, `status`, `total` or `created`. */
  readonly sort: string;
  readonly desc: boolean;
  /** 1-based. */
  readonly page: number;
  readonly rows: number;
}

/** The list as it first opens: newest first, ten rows. */
export function defaultQuery(): Query {
  return { q: "", status: "", sort: "created", desc: true, page: 1, rows: 10 };
}

const DIGITS = /^\d{1,6}$/;

function number(s: string | null, fallback: number): number {
  return s !== null && DIGITS.test(s) ? Number(s) : fallback;
}

/** Reads the list state of a request's query. */
export function queryOf(params: URLSearchParams): Query {
  const status = params.get("status") ?? "";
  const sort = params.get("sort") ?? "";
  const rows = number(params.get("rows"), 10);
  return {
    q: (params.get("q") ?? "").trim(),
    status: isStatus(status) ? status : "",
    sort: SORTS.includes(sort) ? sort : "created",
    desc: params.get("dir") !== "asc",
    page: number(params.get("page"), 1),
    rows: PAGE_SIZES.includes(rows) ? rows : 10,
  };
}

/** Whether a search or filter is active (Clear All has something to clear). */
export function filtered(q: Query): boolean {
  return q.q !== "" || q.status !== "";
}

/** The number of active filters (the toolbar's badge): 1 with a status filter. */
export function activeFilters(q: Query): number {
  return q.status === "" ? 0 : 1;
}

function base(q: Query, sortBy: string, descending: boolean): string {
  const p = new URLSearchParams({ sort: sortBy, dir: descending ? "desc" : "asc" });
  if (q.q !== "") p.set("q", q.q);
  if (q.status !== "") p.set("status", q.status);
  p.set("rows", String(q.rows));
  return `/orders?${p.toString()}`;
}

/** The link that sorts by a column: the next direction when it is the sort already. */
export function sortHref(q: Query, column: string): string {
  const next = q.sort === column ? !q.desc : column === "created";
  return base(q, column, next);
}

/** The direction to show on a column heading: `asc` or `desc` for the sorted column, `""` for another. */
export function direction(q: Query, column: string): "asc" | "desc" | "" {
  if (q.sort !== column) return "";
  return q.desc ? "desc" : "asc";
}

/** The page link pattern for the pager, with the literal placeholder `{page}`. */
export function pagePattern(q: Query): string {
  return `${base(q, q.sort, q.desc)}&page={page}`;
}
