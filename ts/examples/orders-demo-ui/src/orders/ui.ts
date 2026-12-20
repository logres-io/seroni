import type { Clock } from "@seroni/core";
import { csrfCheck, problem, redirect, route, type HttpMiddleware, type Route } from "@seroni/http";
import { appShell, type AppShellProps } from "@seroni/kit";
import { isDatastar, type Flash, type Views } from "@seroni/views";
import { cents, emptyForm, validate, type NewOrderForm } from "./form.ts";
import { isStatus } from "./order.ts";
import { notFoundPage, orderDrawer, orderPage, orderRow, ordersList, ordersPage, newOrderDialog } from "./pages.ts";
import { defaultQuery, queryOf } from "./query.ts";
import type { Store } from "./store.ts";

/**
 * The messages a flash key in a redirect may stand for. The text never comes from the request: an unknown key shows
 * nothing.
 */
export const FLASHES: ReadonlyMap<string, Flash> = new Map<string, Flash>([
  ["created", { kind: "success", summary: "Order created." }],
  ["cancelled", { kind: "success", summary: "Order cancelled." }],
  ["not-cancellable", { kind: "error", summary: "That order cannot be cancelled.", detail: "Only pending or paid orders can be." }],
]);

const SHELL: AppShellProps = {
  logoHref: "/orders",
  nav: [
    {
      items: [
        { label: "Orders", href: "/orders", icon: "list", current: true },
        { label: "Admin", href: "/admin", icon: "settings" },
      ],
    },
  ],
  user: { name: "Demo user", email: "demo@example.com", initials: "D" },
  version: "demo",
  profileHref: "/orders",
  signOutAction: "/orders",
};

/** The shell around every page: the navigation and the signed-out demo user. */
export const shell = appShell(() => SHELL);

/** What {@link ordersRoutes} needs. */
export interface OrdersOptions {
  readonly views: Views;
  readonly store: Store;
  readonly clock: Clock;
  /** The demo's own origin, for the same-origin check of a POST (`http://127.0.0.1:<port>`). */
  readonly publicBaseUrl: string;
}

const MODULE = "orders-ui";

/** The text fields of a form post, first value each (a map: the names come from the client); a body that is no form is empty. */
async function formValues(req: Request): Promise<ReadonlyMap<string, string>> {
  const out = new Map<string, string>();
  try {
    for (const [name, value] of (await req.formData()).entries()) {
      if (typeof value === "string" && !out.has(name)) out.set(name, value);
    }
  } catch {
    out.clear();
  }
  return out;
}

/**
 * The CSRF defence of a POST that carries no token: the browser says where the request came from (`Sec-Fetch-Site`,
 * then `Origin`), and anything but this site is refused with 403. A request with neither header passes, as in the
 * Go and Java demos. It is the check the sessions' guard makes (`csrfCheck`), which the demo has no sessions to run.
 */
function sameSite(publicBaseUrl: string): HttpMiddleware {
  return async (state, next) => {
    const refusal = csrfCheck(state.request, { publicBaseUrl, refuseWithoutProvenance: false, acceptForms: true });
    return refusal !== null ? problem(refusal) : next(state);
  };
}

function seeOther(result: { readonly ok: true; readonly value: Response } | { readonly ok: false; readonly error: string }): Response {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/**
 * The orders pages: a list with search, a status filter, sort and paging; a record drawer loaded by the server; a
 * create dialog validated by the server; a confirmed cancel. Every route answers a browser navigation with a full
 * page and a Datastar request with patches, so the pages work without JavaScript too (links, GET and POST forms,
 * post/redirect/get).
 */
export function ordersRoutes(o: OrdersOptions): readonly Route[] {
  const { views, store, clock } = o;
  const guard = [sameSite(o.publicBaseUrl)];

  async function listPage(req: Request, status: number, form: NewOrderForm): Promise<Response> {
    const params = new URL(req.url).searchParams;
    const q = queryOf(params);
    const listing = store.list({ q: q.q, status: q.status, sort: q.sort, descending: q.desc, page: q.page, rows: q.rows });
    const flash = FLASHES.get(params.get("flash") ?? "");
    return views.page(req, "Orders", ordersPage({ query: q, listing, form }), { status, ...(flash !== undefined ? { flashes: [flash] } : {}) });
  }

  async function detail(req: Request, id: string): Promise<Response> {
    const found = store.find(id);
    if (isDatastar(req)) {
      return views.stream(req, (p) => {
        if (found === undefined) {
          p.signals({ selOrder: "" });
          p.flash("error", "That order no longer exists.");
          return;
        }
        p.signals({ selOrder: found.id });
        p.inner("#order-drawer", orderDrawer(found));
      });
    }
    if (found === undefined) return views.page(req, "Not found", notFoundPage(), { status: 404 });
    return views.page(req, `Order ${found.id}`, orderPage(found));
  }

  async function create(req: Request): Promise<Response> {
    const f = validate(await formValues(req));
    if (f.errors.size > 0) {
      // an expected failure: the form again with its errors (200 for Datastar, 422 for a navigation)
      if (isDatastar(req)) return views.stream(req, (p) => p.outer(newOrderDialog(f)));
      return listPage(req, 422, f);
    }
    // validate() accepted the status, so it is one of the statuses
    const status = isStatus(f.status) ? f.status : "PENDING";
    const created = store.add(f.customer, status, cents(f.amount), new Date(clock.now()));
    if (isDatastar(req)) {
      return views.stream(req, (p) => {
        // The list is reloaded from the defaults and the dialog is replaced by a fresh one: the old element
        // leaves the top layer with it, which a morph would not do.
        const q = defaultQuery();
        const listing = store.list({ sort: q.sort, descending: q.desc, page: 1, rows: q.rows });
        p.outer(ordersList({ query: q, listing, form: emptyForm() }));
        p.replace("#new-order", newOrderDialog(emptyForm()));
        p.flash("success", "Order created.", `${created.customer} (${created.id})`);
        p.focus("new-order-open");
      });
    }
    return seeOther(await views.seeOther(req, "/orders?flash=created"));
  }

  async function cancel(req: Request, id: string): Promise<Response> {
    const cancelled = store.cancel(id);
    if (isDatastar(req)) {
      return views.stream(req, (p) => {
        if (cancelled === undefined) {
          p.flash("error", "That order cannot be cancelled.", "Only pending or paid orders can be.");
          return;
        }
        p.outer(orderRow(cancelled));
        p.flash("success", "Order cancelled.", cancelled.customer);
      });
    }
    return seeOther(await views.seeOther(req, `/orders?flash=${cancelled === undefined ? "not-cancellable" : "cancelled"}`));
  }

  const idOf = (c: { readonly params: unknown }): string => (c.params as { readonly id: string }).id;

  return [
    route({ method: "GET", path: "/", module: MODULE, handler: () => redirect("/orders") }),
    route({ method: "GET", path: "/orders", module: MODULE, handler: (req) => listPage(req, 200, emptyForm()) }),
    route({ method: "GET", path: "/orders/{id}", module: MODULE, handler: (req, c) => detail(req, idOf(c)) }),
    route({ method: "POST", path: "/orders", module: MODULE, middleware: guard, acceptForms: true, handler: (req) => create(req) }),
    route({ method: "POST", path: "/orders/{id}/cancel", module: MODULE, middleware: guard, acceptForms: true, handler: (req, c) => cancel(req, idOf(c)) }),
  ];
}
