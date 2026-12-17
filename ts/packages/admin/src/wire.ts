import type { Boot, HealthReport, Logger, Result, ServiceError } from "@seroni/core";
import { err, formatRfc3339, serviceError } from "@seroni/core";
import { Arr, Bool, DateTime, Enum, Opt, Rec, Str, genericName, type AnyRec, type RecSchema } from "@seroni/openapi";
import type { SchemaBase, Static } from "@seroni/schema";

/** The largest page an admin list serves; a limit below 1 is 1 and above it is this. */
export const MAX_LIMIT = 200;

export function clampLimit(limit: number): number {
  return Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)));
}

/** One page of a list: `nextCursor` goes in as `after` and is absent on the last page. */
export interface AdminPage<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
}

/** The component `Page{Item}` of a page of records. */
export function pageOfSchema<P extends Record<string, SchemaBase<unknown>>>(item: RecSchema<P>) {
  return Rec(genericName("Page", item as unknown as AnyRec), { items: Arr(item), nextCursor: Opt(Str()) });
}

/**
 * Cuts one page out of a list sorted ascending by a unique key: the items after the cursor, at most
 * `limit`. The cursor is the key of the last item of the previous page.
 */
export function pageOf<T>(
  sorted: readonly T[],
  key: (item: T) => string,
  after: string | undefined,
  limit: number,
): AdminPage<T> {
  const size = clampLimit(limit);
  let start = 0;
  if (after !== undefined) {
    while (start < sorted.length && !(key(sorted[start] as T) > after)) start++;
  }
  const items = sorted.slice(start, start + size);
  const last = items.at(-1);
  return last !== undefined && start + size < sorted.length ? { items, nextCursor: key(last) } : { items };
}

export const AdminSectionView = Rec("AdminSectionView", {
  id: Str(),
  title: Str(),
  path: Str(),
  permission: Str(),
  icon: Opt(Str()),
  description: Opt(Str()),
});
export type AdminSectionView = Static<typeof AdminSectionView>;

export const AdminNavigation = Rec("AdminNavigation", { sections: Arr(AdminSectionView) });
export type AdminNavigation = Static<typeof AdminNavigation>;

export const AdminCheck = Rec("AdminCheck", {
  name: Str(),
  status: Enum(["UP", "DOWN", "TIMED_OUT"]),
  critical: Bool(),
});
export type AdminCheck = Static<typeof AdminCheck>;

export const AdminAbout = Rec("AdminAbout", {
  application: Str(),
  framework: Opt(Str()),
  environment: Str(),
  startedAt: DateTime(),
  ready: Bool(),
  checks: Arr(AdminCheck),
});
export type AdminAbout = Static<typeof AdminAbout>;

/** The checks without their failure reasons, which can name hosts and connection strings. */
export function checksOf(report: HealthReport): readonly AdminCheck[] {
  return Object.entries(report.checks).map(([name, c]) => ({
    name,
    status: c.status,
    critical: c.informational !== true,
  }));
}

/** The start instant as the document writes it, in whole milliseconds. */
export function startedAtOf(boot: Boot): string {
  return formatRfc3339(boot.clock.now());
}

/** A failure the caller cannot act on: the cause goes to the log, never to the answer. */
export function internal(logger: Logger, what: string, code: string, cause: string): Result<never, ServiceError> {
  logger.error("an admin operation failed", { operation: what, code, error: cause });
  return err(serviceError(500, "INTERNAL", "internal error", {}, { logged: true }));
}
