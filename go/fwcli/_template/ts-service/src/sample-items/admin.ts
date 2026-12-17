import { adminSection } from "@seroni/admin";
import { err, ok, serviceError, type Logger } from "@seroni/core";
import type { Db } from "@seroni/db";
import { Int32, Rec, bind, operation, type BoundOperation } from "@seroni/openapi";
import { ADMIN_VIEW_PERMISSION } from "./domain.ts";
import { sampleItemQueries } from "./repository.ts";

// The sample items' section of the admin area: how many are open and closed.

const SampleItemsOverview = Rec("SampleItemsOverview", { open: Int32(), closed: Int32() });

const overviewOperation = operation({
  id: "getAdminSampleItemsOverview",
  method: "GET",
  path: "/api/admin/sample-items/overview",
  summary: "Count the client's sample items by status",
  tags: ["admin"],
  auth: { context: true, permission: ADMIN_VIEW_PERMISSION },
  response: SampleItemsOverview,
});

export const sampleItemsAdminSection = adminSection({
  id: "sample-items",
  title: "Sample items",
  path: "/admin/sample-items",
  permission: ADMIN_VIEW_PERMISSION,
  icon: "i-lucide-layers",
  description: "Overview of open and closed sample items.",
  operations: [overviewOperation],
});

export function bindSampleItemsAdmin(deps: { readonly db: Db; readonly logger: Logger }): readonly BoundOperation[] {
  return [
    bind(
      overviewOperation,
      async ({ ctx }) => {
        const counts = await sampleItemQueries.countByStatus(deps.db, { clientId: ctx.client });
        if (!counts.ok) {
          deps.logger.error("sample-items: the overview failed", { kind: counts.error.kind, error: counts.error.message }, ctx);
          return err(serviceError(500, "INTERNAL", "internal error"));
        }
        return ok({ open: counts.value.open, closed: counts.value.closed });
      },
      { module: "sample-items", logger: deps.logger },
    ),
  ];
}
