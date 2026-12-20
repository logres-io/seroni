import { adminPermission, adminSection, declareAdmin, type Admin } from "@seroni/admin";
import { activityAdmin, eventTypesAdmin, rolesAdmin, usersAdmin, type PlatformAdmin } from "@seroni/admin/platform";
import { ApplicationCode, ClientId, err, ok, serviceError, type Logger, type Result, type ServiceError } from "@seroni/core";
import { defineQueries, sqlQuery, type Db, type DbError, type SqlRow } from "@seroni/db";
import { Int, Int32, Rec, bind, operation, type BoundOperation } from "@seroni/openapi";
import { authSecurity, sessionOperations } from "@seroni/auth";
import type { DocumentSpec } from "@seroni/openapi";
import { orderOperations } from "./api/routes.ts";

// The demo with its whole admin area: the framework's about and configuration sections, the
// platform-backed sections (event types, roles, users and invitations, events and dispatch jobs) and
// the application's own, the orders overview. Its document is conformance/openapi/orders-demo-admin.json,
// the same one as Go's and Java's demo write.

/** The application's code on the platform: the admin permissions start with it. */
export const APPLICATION = ApplicationCode.of("orders-demo");

export interface OrdersOverview {
  readonly open: number;
  readonly cancelled: number;
  readonly openTotalCents: number;
}

const OrdersOverviewView = Rec("OrdersOverview", { open: Int32(), cancelled: Int32(), openTotalCents: Int() });

/** Opens the orders overview section. */
export const ADMIN_ORDERS_VIEW = adminPermission(APPLICATION, "orders", "view");

const overviewQueries = defineQueries({
  overview: sqlQuery.one<{ readonly clientId: ClientId }, OrdersOverview>(
    `
      SELECT
        count(*) FILTER (WHERE o.status = 'OPEN') AS open,
        count(*) FILTER (WHERE o.status = 'CANCELLED') AS cancelled,
        COALESCE(sum(t.total) FILTER (WHERE o.status = 'OPEN'), 0) AS open_total_cents
      FROM orders o
      LEFT JOIN (
        SELECT order_id, sum(quantity * unit_price_cents) AS total FROM order_lines GROUP BY order_id
      ) t ON t.order_id = o.id
      WHERE o.client_id = :clientId
    `,
    (row: SqlRow): Result<OrdersOverview, DbError> =>
      ok({
        open: Number(row["open"]),
        cancelled: Number(row["cancelled"]),
        openTotalCents: Number(row["open_total_cents"]),
      }),
  ),
});

const overviewOperation = operation({
  id: "getAdminOrdersOverview",
  method: "GET",
  path: "/api/admin/orders/overview",
  summary: "Count the client's orders by status",
  tags: ["admin"],
  auth: { context: true, permission: ADMIN_ORDERS_VIEW },
  response: OrdersOverviewView,
});

export const ordersAdminSection = adminSection({
  id: "orders",
  title: "Orders",
  path: "/admin/orders",
  permission: ADMIN_ORDERS_VIEW,
  icon: "i-lucide-shopping-cart",
  description: "Open and cancelled orders.",
  operations: [overviewOperation],
});

/** The platform-backed sections, in navigation order. */
export const platformParts: readonly PlatformAdmin[] = [
  eventTypesAdmin(APPLICATION),
  rolesAdmin(APPLICATION),
  usersAdmin(APPLICATION),
  activityAdmin(APPLICATION),
];

/** The admin area: the framework's sections, the platform's and the orders overview, in that order. */
export const ordersAdmin: Admin = declareAdmin({
  application: APPLICATION,
  config: true,
  sections: [...platformParts.map((p) => p.section), ordersAdminSection],
});

/** The whole application's document: the orders API, the admin area and the session endpoints. */
export const ordersAdminDocument: DocumentSpec = {
  info: { title: "orders-demo", version: "1" },
  operations: [...orderOperations, ...ordersAdmin.operations, ...sessionOperations],
  security: authSecurity,
};

export function bindOrdersAdmin(deps: { readonly db: Db; readonly logger: Logger }): readonly BoundOperation[] {
  return [
    bind(
      overviewOperation,
      async ({ ctx }): Promise<Result<OrdersOverview, ServiceError>> => {
        const counts = await overviewQueries.overview(deps.db, { clientId: ctx.client });
        if (counts.ok) return counts;
        deps.logger.error("orders: the overview failed", { kind: counts.error.kind, error: counts.error.message }, ctx);
        return err(serviceError(500, "INTERNAL", "internal error"));
      },
      { module: "orders-admin", logger: deps.logger },
    ),
  ];
}
