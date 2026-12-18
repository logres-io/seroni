import { ApplicationCode, ClientId, PrincipalId, createContext, err, ok, serviceError, type Permission } from "@seroni/core";
import { adminSection, declareAdmin, type Admin } from "@seroni/admin";
import type { AdminPages } from "@seroni/admin-ui";
import { route, type ContextResolver, type Route } from "@seroni/http";
import { h, type Html } from "@seroni/views";
import { STATUSES, type Store } from "./orders/index.ts";

/** The demo's application code: its admin permissions are `orders:admin:{section}:{action}`. */
export const APPLICATION = "orders";

/** The demo's own admin section, listed beside the framework's pages. */
export const ORDERS_ADMIN = adminSection({
  id: "orders",
  title: "Orders",
  path: "/admin/orders",
  permission: `${APPLICATION}:admin:orders:view`,
  icon: "i-lucide-list",
  description: "How many orders the demo holds, by status.",
});

/**
 * Declares the admin skeleton (about and the configuration page) and the demo's own section. The platform's
 * sections (event types, roles, users, activity) need the platform module and a service account, which the demo
 * does not have, so their pages are not served here.
 */
export function declareDemoAdmin(): Admin {
  const code = ApplicationCode.parse(APPLICATION);
  if (!code.ok) throw new Error(JSON.stringify(code.error));
  return declareAdmin({ application: code.value, config: true, sections: [ORDERS_ADMIN] });
}

/**
 * The demo's ContextResolver. The demo has no sign-in: every request is one administrator of client `demo` holding
 * every admin permission of the application. It exists so the admin pages can be seen locally; a real application
 * resolves the Context from its sign-in (the auth module), and the demo runs only with `APP_ENV=local`.
 */
export const demoAdministrator: ContextResolver = {
  async resolve(_request, correlation) {
    const everything = `${APPLICATION}:admin:*:*` as Permission;
    try {
      return ok(
        createContext({
          client: ClientId.of("demo"),
          correlation,
          principal: { id: PrincipalId.of("usr_demo"), kind: "user", permissions: [everything] },
        }),
      );
    } catch (e) {
      return err(serviceError(500, "INTERNAL", e instanceof Error ? e.message : "the demo's context cannot be made"));
    }
  },
};

/** The section's content: one line per status. */
export function orderCounts(store: Store): Html {
  return h(
    "ul",
    { id: "orders-admin-counts", class: "flex flex-col gap-1 text-sm" },
    STATUSES.map((status) => h("li", null, h("span", { class: "font-medium" }, status), `: ${store.list({ status, page: 1, rows: 1 }).total}`)),
  );
}

/** The demo's own admin page, drawn in the admin shell by the pages. */
export function adminRoutes(pages: AdminPages, store: Store): readonly Route[] {
  return [
    route({
      method: "GET",
      path: ORDERS_ADMIN.path,
      module: "orders-admin",
      auth: { context: true },
      handler: (req, c) => pages.page(req, c.ctx, ORDERS_ADMIN.id, "Orders", orderCounts(store)),
    }),
  ];
}
