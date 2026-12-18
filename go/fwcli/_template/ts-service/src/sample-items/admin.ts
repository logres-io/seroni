import { adminSection } from "@seroni/admin";
import type { AdminPages } from "@seroni/admin-ui";
import { err, ok, serviceError, type ClientId, type Logger, type Result, type ServiceError } from "@seroni/core";
import type { Db } from "@seroni/db";
import { route, type Route } from "@seroni/http";
import { Int32, Rec, bind, operation, type BoundOperation } from "@seroni/openapi";
import type { Ui } from "@seroni/ui";
import { h, id, type Html } from "@seroni/views";
import { ADMIN_VIEW_PERMISSION } from "./domain.ts";
import type { Translate } from "./pages.ts";
import { sampleItemQueries, type SampleItemCounts } from "./repository.ts";

// The sample items' section of the admin area: how many are open and closed. The JSON operation and
// the page, drawn in the admin shell, read the same counts.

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

/** The client's counts; the caller learns nothing of a database failure, the log does. */
async function overview(deps: { readonly db: Db; readonly logger: Logger }, client: ClientId): Promise<Result<SampleItemCounts, ServiceError>> {
  const counts = await sampleItemQueries.countByStatus(deps.db, { clientId: client });
  if (counts.ok) return counts;
  deps.logger.error("sample-items: the overview failed", { kind: counts.error.kind, error: counts.error.message });
  return err(serviceError(500, "INTERNAL", "internal error"));
}

export function bindSampleItemsAdmin(deps: { readonly db: Db; readonly logger: Logger }): readonly BoundOperation[] {
  return [
    bind(
      overviewOperation,
      async ({ ctx }) => {
        const counts = await overview(deps, ctx.client);
        return counts.ok ? ok({ open: counts.value.open, closed: counts.value.closed }) : counts;
      },
      { module: "sample-items", logger: deps.logger },
    ),
  ];
}

/** The counts of each status, with how many of them are flagged. */
function overviewPanel(t: Translate, counts: SampleItemCounts): Html {
  const row = (label: string, total: number, flagged: number): Html =>
    h("li", null, h("span", { class: "font-medium" }, label), ": ", t("sampleitem.admin.count", { total, flagged }));
  return h(
    "ul",
    { id: id("sample-items-admin-counts"), class: "flex flex-col gap-1 text-sm" },
    row(t("sampleitem.status.open"), counts.open, counts.openFlagged),
    row(t("sampleitem.status.closed"), counts.closed, counts.closedFlagged),
  );
}

/** The section's page, in the admin shell. The pages refuse a viewer without the section's permission, as the operation does. */
export function sampleItemsAdminPage(deps: {
  readonly db: Db;
  readonly logger: Logger;
  readonly ui: Ui;
  readonly pages: AdminPages;
}): Route {
  return route({
    method: "GET",
    path: sampleItemsAdminSection.path,
    module: "sample-items-admin",
    auth: { context: true },
    handler: async (req, c) => {
      const counts = await overview(deps, c.ctx.client);
      if (!counts.ok) return counts;
      const { messages } = deps.ui.views.context(req);
      const t: Translate = (key, args) => messages.t(key, args);
      return ok(await deps.pages.page(req, c.ctx, sampleItemsAdminSection.id, t("sampleitem.list.title"), overviewPanel(t, counts.value)));
    },
  });
}
