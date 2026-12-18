---
name: flowcatalyst-admin-pages
description: Use when an application built on the FlowCatalyst framework needs its admin area (Go `admin` + `adminui`, Java `Admin` + `AdminPages`, Rust `seroni-admin` + `seroni-ui`, TypeScript `@seroni/admin` + `@seroni/admin-ui`), which means mounting the framework's admin sections and operations (about, configuration, event types, roles, users and invitations, activity, flags, partitions, Java's platform config), mounting server-rendered admin pages, adding the application's own admin section in the admin shell, or replacing one standard page.
---

# The admin area of a server-rendered service

The framework draws the admin area for you in Go, Java and TypeScript: the application's own app shell with its
navigation replaced by the admin sections the viewer may use, and a page for each of the framework's
sections. Each page calls its section's typed operations **in process** with the request's `Context`,
so the operations' permission checks, validation, platform confinement and error mapping all still
apply. You write only your own sections' pages.

In Rust, pre-built server-rendered admin page helpers (`adminui` / `AdminPages`) do not exist yet:
`seroni-admin` (`AdminRegistry`, `AdminSection`, `AdminOperation`) provides the registry, navigation and
typed `/api/admin/...` operations (for the SPA or your own handlers), and `seroni-ui` (`Views`,
`ShellBuilder`) provides the server-rendered shell and Datastar helpers.

Full page: <https://docs.logres.io/framework/ui/server-rendered/>.
The admin registry and its permissions: <https://docs.logres.io/framework/web/admin/>.

## Before you start

1. The application has the server-rendered UI and its shell (Go `fwui` with `views.WithShell`, Java
   `Views.builder(assets).shell(...)`, Rust `seroni_ui::ViewsConfig::with_shell`, TypeScript
   `ui.build(boot, { views: { shell } })` of `@seroni/ui`); admin pages edit that shell's navigation
   for admin pages only.
2. The admin sections are registered: Go `admin.Declare(web, code)` with `adm.Config()` and the
   platform's sections; Java `Admin.declare(app, code).config()` and `PlatformAdmin`'s sections;
   Rust `AdminRegistry::new(runtime, operators_only)` with `register_config_section`,
   `register_flags_section`, `register_partitions_section`, plus `seroni-logres`
   (`register_catalog_sections`, `register_users_section`, `register_activity_section`) and
   `registry.mount(&mut router)`; TypeScript `declareAdmin({ application, config: true, sections })`
   (`@seroni/admin`; the platform's sections `eventTypesAdmin`, `rolesAdmin`, `usersAdmin`,
   `activityAdmin` from `@seroni/admin/platform`, each a `section` and a `bind`) and `admin.build(boot)`.
3. Requests resolve a `Context` (the auth module). Every admin route requires one.

## Mounting the pages

Go, from `go/ui/fwui/examples/orders-demo-templ/main.go`:

```go
adminPages, err := adminui.New(mod, adm, adminui.BackTo("/orders"))
if err != nil {
	return nil, err
}
srv, err := httpfw.NewServer(b, web,
	[]*httpfw.Routes{mod.Routes(), pages, admRoutes, adminPages.Routes(), adminRoutes(adminPages, store)},
	httpfw.WithResolver(demoAdministrator{}))
```

Java, from `OrdersJteDemo` in `java/examples/orders-demo-jte`:

```java
AdminRegistry registry = admin.mount(b, routes);
AdminPages pages = AdminPages.builder(views, registry).backTo("/orders").build();
Routes adminRoutes = routes.forModule("orders-admin");
pages.routes(adminRoutes);
```

TypeScript, from `ts/examples/orders-demo-ui/src/app.ts`:

```ts
const bound = admin.build(boot);
if (!bound.ok) return bound;
const pages = AdminPages.create(built.value, admin, { operations: bound.value, backTo: "/orders" });
// routes: ...served.value (serveOperations), ...pages.value.routes(), ...adminRoutes(pages.value, store)
```

Give the pages' routes to the **same server** as the admin operations' routes: a page calls them in
process, and start-up refuses an operation that is declared but not bound.

| Option | Go | Java | TypeScript (`AdminPagesOptions`) |
|---|---|---|---|
| The "Back to the application" link (a local path) | `adminui.BackTo(path)` | `.backTo(path)` | `backTo: path` |
| Rows per list page (1 to 200, default 25) | `adminui.PageSize(n)` | `.pageSize(n)` | `pageSize: n` |
| Serve a standard page yourself | `adminui.Without(adminui.Roles)` | `.without(AdminPages.ROLES)` | `without: [ROLES]` |

## Your own section

Register it in the admin registry, then draw its page in the admin shell. The page refuses a viewer
who may not use the section (its permission; a platform operator for an operators-only section).

```go
var ordersAdmin = admin.NewSection("orders", "Orders", admin.PathPrefix+"/orders", application+":admin:orders:view").
	WithIcon("i-lucide-list").WithDescription("How many orders the demo holds, by status.")

rt.HandleContext("GET "+ordersAdmin.Path, func(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
	return pages.Page(w, r, cx, ordersAdmin.ID, "Orders", orderCounts(store))
})
```

```java
routes.get(SECTION.path(), r -> pages.page(r, SECTION.id(), "Orders", counts(store)), RouteOptions.requiresContext());
```

```ts
export const ORDERS_ADMIN = adminSection({ id: "orders", title: "Orders", path: "/admin/orders",
  permission: `${APPLICATION}:admin:orders:view`, icon: "i-lucide-list" });
route({ method: "GET", path: ORDERS_ADMIN.path, module: "orders-admin", auth: { context: true },
  handler: (req, c) => pages.page(req, c.ctx, ORDERS_ADMIN.id, "Orders", orderCounts(store)) });
```

In Rust register the section with `registry.section(AdminSection::new("orders", "Orders", format!("{PATH_PREFIX}/orders"), ...).with_icon("i-lucide-list"))`
and attach any `AdminOperation`s so `AdminRegistry::mount` validates permissions and binds routes.

## Rules

- Do not hand-build pages for the framework's sections in Go, Java or TypeScript; replace one only
  with `Without` / `without`. Two versions of a page drift, and only one is tested against the operations.
- Read data through the section's typed operations, never a second query or platform client: the
  operation holds the permission check and the client confinement.
- Show an action only when the viewer holds the permission of the operation it calls, and let its
  route check it again (as the framework's pages do): hiding a button is not a permission check.
- Answer a credential shown once (an invitation link, a revealed secret) with
  `Cache-Control: no-store`, and never put it in a redirect, a list or a log line: it would be
  stored or replayed.
- New words go in the `admin.` namespace, in every catalog the application ships (en and af in
  the kit): a missing key shows the key to the reader.
- Use the kit's components and its `fc-*` classes in your section's page, with no colour of your
  own, so the application's theme and a client's override style it.
- The `platform-config` section's page is Java's only. TypeScript has the section's operations
  (`platformConfigAdmin`, `@seroni/admin/platform-config`) without a page; Go and Rust have neither.

## Done means

- `GET /admin` sends a viewer to the first section they may use, and each page renders as a
  document and as a Datastar patch (in Go, Java and TypeScript server-rendered apps), or `GET /api/admin/navigation`
  returns the visible sections (including Rust `seroni-admin`).
- A test signs in a viewer without a section's permission and gets `403` from its page/operations,
  with the section missing from navigation.
- Your section is listed in the admin navigation and drawn in the admin shell.
