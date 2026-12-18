# Contract: the server-rendered admin pages

Status: **written 2026-12-04**, before the code; **built in Go and Java 2026-12-04** (STATUS row GAU), and in TypeScript 2026-12-18 (`@seroni/admin-ui`, `AdminPages.create`; the standard sections about, config, event types, roles, users, activity and workflows), for the owner's ruling of that day on the application
template's decision 5 (c) ([application template](application-template.md) section 15): the admin area of a
server-rendered service (the shell and the framework's sections) is built in Go's `go/ui` modules and Java's
`framework-ui`, as its own plan item, before the template, which uses it from its first version. Go first,
then Java. Decisions this text takes beyond the ruling are in section 13 for the owner.

Builds on: [admin](admin.md) (the registry, the permission model, the wire of every section),
[platform config](platform-config.md) (section 4, the wire of the `platform-config` section),
[server-rendered UI](server-rendered-ui.md) (the kit, pages and patches, the shell), [i18n](i18n.md),
[sessions and login](sessions-and-login.md) (section 7.2, form posts), [MCP](mcp.md) section 6 (the
in-process call of an operation, which these pages use the same way).

Why a contract of its own: the pages sit between three contracts (the admin wire, the server-rendered kit and
the i18n catalogs) and add routes, permissions and an answer for every failure that none of them has. The
server-rendered UI contract gains two amendments (section 11 here).

## 1. What it is

The admin contract's sections are typed JSON operations; until now their only pages were the Vue pages of
`@flowcatalyst/ui` (admin contract sections 6 and 13), which need the Node build of a single-page application.
A server-rendered service (the default UI, ruling 2026-11-17) had no admin pages. These are the same pages,
rendered on the server with the kit's components and Datastar:

| Section id | Page | Go | Java |
|---|---|---|---|
| `about` | the application, its environment, readiness and checks | yes | yes |
| `config` | the settings, where each came from, secret status, health | yes | yes |
| `event-types` | the event types and, in a drawer, their specification versions | yes | yes |
| `roles` | the roles and, in a drawer, their permissions | yes | yes |
| `users` | the users and invitations; invite; in a drawer: resend by mail, a new link, revoke | yes | yes |
| `activity` | the events and dispatch jobs; a drawer for each, with the payload, the jobs and the attempts | yes | yes |
| `platform-config` | the platform's properties and secrets for the application; add, change, delete, reveal | no (section 12) | yes |

**The rule** (owner ruling 2026-12-04, stated for `CLAUDE.md`): a server-rendered service uses these pages for
the framework's sections and does not build its own pages for them. Its own sections keep their own pages,
rendered in the same admin shell (section 4).

## 2. Where it lives

- **Go:** the package `adminui` in the module `go/ui/fwui`
  (`github.com/flowcatalyst/framework/go/ui/fwui/adminui`). It needs the admin registry and the in-process call,
  both in the core module, so it cannot live in `go/ui`, which depends on no framework module (server-rendered
  UI contract section 1). Its templates are templ files beside the code; the generated files are committed.
- **Java:** the package `io.flowcatalyst.framework.ui.admin` in `framework-ui`, with `framework-admin` as an
  **optional** dependency (as `framework-push` and `framework-longrun` are): an application that uses the pages
  declares `framework-admin` itself, which it has anyway. Its pages are written in Java as compositions of the
  kit's components (`Kit`, which returns JTE `Content`), with the few elements between them built through
  `Markup`, which escapes every text and attribute: not JTE files (found by the build, 2026-12-04). A page here is
  the kit's components and nothing of its own, and Java code over `Kit` keeps that visible to the compiler and
  NullAway; a JTE file would add a template compiler pass for markup the kit already holds.

Neither depends on the platform's modules (`go/flowcatalyst`, `framework-flowcatalyst`): the pages know the
platform sections only by their operation ids and their wire (section 3).

## 3. Where a page's data comes from

A page **calls the section's typed operations in process**, by their operation ids, through the seam the MCP
adapter uses: Go `httpfw.CallOperation`, Java `OperationCalls.call`. The operation runs as for an HTTP request
with the page request's `Context`: its permission check, its operators-only gate, its parameters and body, its
handler, the platform module's confinement and its error mapping. The pages add **no second path to the data**,
read no platform client and parse no platform answer.

1. **Lookup.** At build, the pages read the admin registry (Go `*admin.Declared`, Java `AdminRegistry`) and
   find each operation by its id (`listAdminUsers`, admin contract sections 4 and 10 to 12, platform-config
   contract section 4) in the section of the same id. A page is mounted **only for a standard section the
   registry has**; a section the application did not register has no page and no route.
2. **The answer** is decoded into the page's own view types, structural copies of the wire (as the Vue
   pages' are). An unknown field is ignored; a missing optional one is absent.
3. **An operation that is not bound** in the server that serves the page (its module's routes were not given to
   the same server) is a wiring defect, and start-up already refuses it: the server refuses every declared operation
   that is not bound (found by the build, 2026-12-04). The pages keep a guard all the same: should the call find no
   route, the page answers `500` and the log names the operation.
4. **Failures** come back as the operation's error envelope (`{"error": code, "message": ..., "details"?: {field:
   message}}`, the http contract's):
   - a `4xx` is shown with its message (the platform modules pass on the platform's reasons in its words, admin
     contract section 12.1 rule 4);
   - `502 PLATFORM_ERROR`, `502 PLATFORM_UNAVAILABLE`, `502 PLATFORM_FORBIDDEN` and `503
     PLATFORM_NOT_CONFIGURED` are shown with their message too: those messages are written to name no host,
     token or platform text (admin contract section 11 rule 3) and they tell the operator what to fix;
   - any other `5xx` shows a generic sentence (the cause is in the log).
   On a page the failure replaces the table with an alert; in a drawer it is an alert in the drawer; after an
   action it is a flash message (Datastar) or the page again with the alert (a native form post). A validation
   failure (`400` with `details`) puts each detail on its field when the form has that field.

## 4. Turning it on, and the shell

Go:

```go
adm := admin.Declare(web, app.Code())   // declaring, as today; sections added by their packages
ui := fwui.Declare(app)
...
mod, err := ui.Build(b, fwui.WithViews(views.WithShell(shellFor)))
pages, err := adminui.New(mod, adm, adminui.BackTo("/orders"))
srv, err := httpfw.NewServer(b, web, []*httpfw.Routes{mod.Routes(), admRoutes, platformRoutes, pages.Routes(), own})
```

Java:

```java
AdminPages pages = AdminPages.builder(views, app.get(AdminRegistry.class)).backTo("/orders").build();
pages.routes(routes);
```

Options (both languages): **back to** (the link out of the admin area, default `/`), **page size** (rows per
list page, default 25, clamped to 1 to 200 as the server clamps), **without** (standard section ids whose page
the application serves itself: no route is mounted for them; the section stays in the navigation, so the
application's page must answer at the section's path).

**The shell.** An admin page is a document in the application's own app shell (`views.WithShell`, Java
`Views.Builder.shell`) with its navigation replaced for that page (section 11):

1. one section (a labelled group, with the settings icon), titled "Admin", with an item for each section the viewer may use (admin contract section 3,
   layer 2: the section's permission, and a platform operator for an operators-only section; Go
   `admin.VisibleTo`, Java `Admin.visibleTo`), in registration order, the current one marked;
2. a last group with one item, "Back to the application", to the back-to path.

Logo, user, version, profile, reset-password and sign-out stay the application's. A standard section's title
and icon are the pages' own (from the catalogs, section 9); any other section shows its registered title, and
its icon (the registered name without `i-lucide-`) when the kit's sprite has it, else `layout-grid`.

Every page starts with **breadcrumbs**: "Admin" (to `/admin`), the section (to its path), and, on a record's own
page, the record; the last is not a link and carries `aria-current="page"` (the kit's `breadcrumb`).

**An application's own section** (the demo's `orders`) renders its page through the pages so it gets the same
shell and breadcrumbs: Go `pages.Page(w, r, cx, sectionID, title, content)`, Java
`pages.page(request, sectionId, title, content)`, TypeScript `pages.page(req, ctx, sectionId, title, content)`. The viewer must be able to use the section (layer 2), else the
answer is the refusal of rule 2 below. Go only: an application with its own shell component
(`views.WithShellComponent`) puts `pages.Navigation(r, cx)` in its shell itself; the edit of section 11 does not
reach such a shell.

## 5. Routes and permissions

Every route requires a `Context` (Go `HandleContext`, Java `RouteOptions.requiresContext()`). The three layers of
admin contract section 3 hold, with the server deciding:

1. **A page route** answers only a viewer who may use its section (layer 2). Anyone else gets `403` and a page
   that says the area is not theirs (with Datastar: an error flash), and no operation is called.
2. **An action** (a button, a form) is shown only when the viewer holds **the permission of the operation it
   calls**, read from the operation (`Info().Permission`, `Operation.permission()`), never written a second time.
3. **An action route** checks that permission itself before calling the operation (`403` and a flash or an
   error page), and the operation checks it again.

`GET /admin` redirects (`303`) to the first section the viewer may use (`about` first when it is listed), or
answers the refusal of rule 1 when there is none.

| Route | Section | Operations | Action permission |
|---|---|---|---|
| `GET /admin/about` | `about` | `getAdminAbout` | |
| `GET /admin/config` (`state`, `q`) | `config` | `listAdminConfig` | |
| `GET /admin/event-types` (`status`, `q`, `after`) | `event-types` | `listAdminEventTypes` | |
| `GET /admin/event-types/{id}` | `event-types` | `getAdminEventType` | |
| `GET /admin/roles` (`q`, `after`) | `roles` | `listAdminRoles` | |
| `GET /admin/roles/{name}` | `roles` | `getAdminRole` | |
| `GET /admin/users` (`show`, `q`, `after`) | `users` | `listAdminUsers`, or `listAdminInvitations` when `show` is `PENDING` or `EXPIRED`; `listAdminRoles` for the invite form when the viewer may use `roles` | |
| `GET /admin/users/{id}` | `users` | `getAdminUser` | |
| `POST /admin/users` | `users` | `inviteAdminUser` | `{app}:admin:users:invite` |
| `POST /admin/users/{id}/resend` (`link`) | `users` | `resendAdminInvitation` | `{app}:admin:users:resend` |
| `POST /admin/users/{id}/revoke` | `users` | `revokeAdminInvitation` | `{app}:admin:users:revoke` |
| `GET /admin/activity` (`view`, `type`, `correlationId`, `status`, `code`, `since`, `after`) | `activity` | `listAdminEvents`, or `listAdminDispatchJobs` when `view` is `jobs` | |
| `GET /admin/activity/events/{id}` | `activity` | `getAdminEvent` | |
| `GET /admin/activity/jobs/{id}` | `activity` | `getAdminDispatchJob` | |
| `GET /admin/platform-config` (`section`, `clientId`) | `platform-config` | `listAdminPlatformConfig` | |
| `POST /admin/platform-config` | `platform-config` | `setAdminPlatformConfig` | `{app}:admin:platform-config:manage` |
| `POST /admin/platform-config/delete` | `platform-config` | `deleteAdminPlatformConfig` | `{app}:admin:platform-config:manage` |
| `POST /admin/platform-config/reveal` | `platform-config` | `revealAdminPlatformConfig` | `{app}:admin:platform-config:reveal` |

The `POST` routes are **form routes** (Go `httpfw.AcceptForms()`, Java the route option): they take the kit's
form bodies, and on a cookie session the provenance rules of sessions contract 7.2 apply as on any other
route. Datastar submits them with `{contentType: 'form', retryMaxCount: 0}` (the kit's `SubmitForm`), so a
failure is not sent twice. A path value is passed to the operation as it came; the operation refuses a malformed
one (`404`, admin contract section 12.1 rule 1).

## 6. How the pages behave

- **One template, a document or a patch** (server-rendered UI section 5): a navigation gets the document, a
  Datastar request the patch of `#fw-page`. Every page works without JavaScript: links, `GET` forms, native form
  posts with post/redirect/get.
- **Filters** are a `GET` form in the kit's `table-toolbar`, submitted to the page's path; the page is the truth
  of its query string, so a filtered page is a link.
- **Paging** is by cursor, as the operations page: `after` in the query; the kit's `cursor-pager` offers
  "Newest" (no `after`) and "Older" (`after` = the answer's `nextCursor`); the browser's Back is "Newer".
- **Drawers.** A row's link is the record's own route. With Datastar, a click selects the row (a signal) and
  fetches that route, which answers with the drawer's content patched into the page's drawer; without it, the
  route renders the record as a page of its own, with the record in the breadcrumbs. Both renderings come from
  one template.
- **Credentials are shown once.** The invitation link (`returnInviteLink`) and a revealed secret are rendered
  only in the answer to the `POST` that asked for them, in a dialog opened by that answer (Datastar: a patched
  dialog; a native post: the page with the dialog open, status `200`); never in a URL, a flash message, a list, a
  log line or a span. The answer carries `Cache-Control: no-store`. Closing the dialog removes the element.
- **After a change** (invite, resend, revoke; set, delete): with Datastar, the list region is patched again
  (from the first page) and a success flash is shown; a native post answers `303` to the page with a fixed
  query key the page maps to a message (never message text in the URL).

## 7. Each page

The content mirrors the Vue pages (admin contract section 13, platform-config contract section 5); the
differences are in section 8.

1. **About**: the application, the environment, the start time, ready or not; a table of the checks (name,
   status, critical).
2. **Config**: the environment and the counts (set, default, unset); filters `state` and `q`; a table of the
   settings (key with its description, module, state, source, the value or "withheld"); the health checks.
3. **Event types**: filters `status` and `q`; a table (code, name, status, versions); the drawer: the fields,
   then each specification version with its status and its schema in a JSON block.
4. **Roles**: filter `q`; a table (name, display name, source, client-managed, permission count); the drawer:
   the fields and the permissions.
5. **Users**: filters `show` (everyone, invitation pending, invitation expired, inactive) and `q` (searched by
   the platform for users; for invitations the page that came back is filtered, as the Vue page does); a table
   (name, email, roles without the application prefix, invitation); **Invite user** (with `invite`): email,
   name, client, the roles (checkboxes of the application's roles when the viewer may read `roles`, else a
   comma-separated field), and "show me the link instead of emailing it"; the drawer: the user's fields, the
   roles and, while an invitation waits, **Resend by email**, **Get a new link** (each with `resend`) and
   **Revoke invitation** (with `revoke`, confirmed first).
6. **Activity**: a switch between events and dispatch jobs (two links); filters per view (event type and
   correlation id; state and job code), and `since` (a `datetime-local` value read as UTC and sent as RFC 3339);
   a table per view; the event drawer: the fields, the context entries, the payload in a JSON block (with a note
   when it was cut) and the event's dispatch jobs, each a link to the job's drawer; the job drawer: the fields,
   the **delivery target** with the admin contract's sentence (section 12.2 rule 2), the retry settings, the
   last error and the attempts (time, duration, response code, success, the error, the response body in a code
   block with a note when it was cut).
7. **Platform config** (Java): filters `section` and `clientId`; a table (section, property, client, type,
   the value or a lock and dots for a secret, updated); **Add** and per row **Edit** and **Delete** (with
   `manage`), **Reveal** (with `reveal`, confirmed first: "this is recorded"). The form: section, property,
   client (a free field with `all-clients`, else *Global* or *Your client*: the `Context`'s client identifier;
   a `Context` without a client gets no choice), plain or secret, the value (a password field for a secret,
   never filled in; `***` is refused for a secret before the call), the description. Without `all-clients` the
   page says that the viewer acts for the global values and their own client only.

## 8. What stays the Nuxt package's, and where the two differ

The Vue pages stay for services whose UI is the single-page application; nothing is removed from
`@flowcatalyst/ui`. A service uses one or the other at `/admin`, never both (the paths are the same).

Differences, deliberate:

- "Newer" is the browser's Back (the Vue pager keeps the cursors it saw in memory).
- The invite form's roles are checkboxes (the Vue page uses the pick list).
- A record's drawer is also a page of its own for a navigation (the Vue drawer is a child route of the list).
- `since` is read as UTC (the Vue page converts the browser's local time).

## 9. Words

Every user-visible string is a catalog message in a new namespace **`admin.`** of the shared kit catalogs
(`ui-kit/messages/<tag>.json`, English and Afrikaans, embedded by both kits; i18n contract section 2 gains the
namespace). A standard section's navigation title is `admin.section.{id}.title`. Data (names, codes, messages
from the operations) is shown as it came. A refusal's message from the platform is in the platform's words.

## 10. Tests both implementations carry

1. **Each page renders** for a viewer who holds its permission, as a document and as a patch, over operations
   that answer canned wire (stand-in sections registered with the standard ids and permissions, so the pages
   are tested against the wire, not the platform).
2. **The navigation** lists exactly the sections the viewer may use, in registration order, with the
   application's own section among them and the back link last; an operators-only section is hidden from a
   viewer who is not a platform operator.
3. **Permissions hide and refuse**: a page route refuses (`403`) a viewer without the section and calls no
   operation; the invite, resend, revoke (and in Java manage and reveal) controls are absent without their
   permissions; each action route refuses (`403`) without its permission and calls no operation.
4. **A drawer patch**: a Datastar request for a record answers one patch of the drawer's content; a navigation
   to the same route answers a document with the record's page.
5. **Failures**: a `502 PLATFORM_ERROR` shows its message; a `404` in a drawer shows "not found"; a server
   whose platform operations are not bound does not start.
6. **Credentials once**: the invitation link appears only in the invite answer, with `Cache-Control: no-store`,
   and not in the list that follows.
7. **The application's own section page** renders in the admin shell with its breadcrumbs.
8. The kit's checks still hold for the pages: no inline script, no `on*` attribute, every icon in the sprite,
   every `admin.` key used exists in English, and every Afrikaans key exists in English.

**No golden fixtures for whole pages.** The kit's fixture conformance (server-rendered UI section 2) stays at
the component level. A page is a composition of components that are each held to their fixtures, over data each
language decodes for itself; golden HTML for a page would pin its composition and break on every change to a
component. The behaviours above are the shared check, written out in each language's tests.

## 11. Amendments to the server-rendered UI contract (its sections 19 and 20)

**A page may edit the shell's props for that page** (added 2026-12-04, for the admin pages): Go
`views.WithShellEdit(func(kit.AppShellProps) kit.AppShellProps)`, a page option; Java a `Views.page` overload
taking a `UnaryOperator<Props.AppShell>`. The edit is applied to the props the application's shell function
answered for the request, before the theme is filled in. Without a shell, or (Go) with the application's own
shell component, the edit does nothing. Without the option the output is unchanged, byte for byte. Its section
19 there.

**An answer that must not be stored keeps `Cache-Control: no-store`** (added 2026-12-04, found by the build:
a document and a Datastar stream replaced the header). Go: a document and a stream keep a `no-store` the handler
set; Java: the handler sets it on the `Response` it returns. Its section 20 there.

## 12. Not built

- The `platform-config` page in Go and TypeScript (TypeScript has the section's operations, `@seroni/admin`, but no page). Go has no `platform-config` section (its operations are Java only; STATUS,
  "Per-client secrets from the platform: Java only").
- A page for the operators-only `partitions` section, the `flags` section and the `migrations` section (they
  have no Vue page either, except as listed in their own contracts).
- Live updates of the admin lists (a push); the pages read when asked.
- Arrow-key navigation of the tables; bulk actions.

## 13. Decisions for the owner

The build takes these; each can be changed without touching the wire.

1. **In-process calls of the operations** rather than calls into the platform modules' Go and Java APIs: one
   path to the data, every rule of the operations kept, and no dependency of the UI modules on the platform
   modules. The cost is a JSON round trip in memory per call.
2. **Where it lives**: a package of the `go/ui/fwui` module and of `framework-ui` (optional dependency), not new
   modules.
3. **The per-page shell edit** (section 11) rather than a second shell function: the application's shell stays
   the one source of its logo, user and sign-out.
4. **`without(ids)`** as the way to replace a standard page, rather than a page value the application passes in.
5. **No golden fixtures for whole pages** (section 10).
6. **`since` read as UTC.**
7. **Java's pages are Java code over the kit** (section 2), not JTE files.
8. **Java's `all-clients` permission** is read as `{app}:admin:platform-config:all-clients`, the application's
   code taken from the section's permission: the pages do not depend on `framework-flowcatalyst`, which names it.
9. **A platform-config row's Edit** is a link to the page with the form open and filled from the row
   (`?edit={section}&editProperty={property}&editClient={client}`), never with the value; it works without
   script and is shown, and honoured, only with `manage`.