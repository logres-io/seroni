import { CursorPager, DataTable, DetailField, DrawerContent, FormSection, PageHeader, TableToolbar, TD, TR } from "@seroni/kit";
import { fragment, h, id, type Html } from "@seroni/views";
import { closeButton, drawerFrame, drawerSignalAttrs, emptyIf, failureAlert, recordLink, toolbar, yesNo } from "../components.ts";
import { DRAWER_BODY_ID, DRAWER_ID, DRAWER_SIGNAL, LIST_REGION_ID } from "../ids.ts";
import { ROLES, type AdminFailure, type SectionPage, type Translate } from "../kernel.ts";
import { readList, recordHref, rowId, withSummary, type ListQuery } from "../lists.ts";
import { readPage, readRole, readRoleDetail, type PageOf, type RoleDetailView, type RoleView } from "../wire.ts";

function rolesContent(t: Translate, q: ListQuery, page: PageOf<RoleView>, f: AdminFailure | undefined): Html {
  return h(
    "div",
    drawerSignalAttrs(),
    PageHeader({ title: t("admin.section.roles.title"), subtitle: t("admin.roles.subtitle") }),
    h(
      "div",
      { id: id(LIST_REGION_ID), class: "flex flex-col gap-4" },
      TableToolbar(toolbar(q, t("admin.roles.search"))),
      f !== undefined
        ? failureAlert(t, f)
        : fragment(
            DataTable(
              {
                id: "admin-roles",
                bodyId: "admin-rows",
                columns: [
                  { label: t("admin.roles.name") },
                  { label: t("admin.roles.display_name") },
                  { label: t("admin.roles.source") },
                  { label: t("admin.roles.client_managed") },
                  { label: t("admin.roles.permissions"), class: "text-right" },
                ],
                empty: emptyIf(page.items.length === 0, t("admin.roles.empty")),
              },
              ...page.items.map((role) =>
                TR(
                  { id: `row-${rowId(role.name)}` },
                  TD({ class: "fc-code" }, recordLink(recordHref(q.path, role.name), role.name, role.name)),
                  TD({}, role.displayName),
                  TD({}, role.source),
                  TD({}, yesNo(t, role.clientManaged)),
                  TD({ class: "text-right tabular-nums" }, String(role.permissionCount)),
                ),
              ),
            ),
            CursorPager(withSummary(t, q.pager(page.nextCursor), page.items.length)),
          ),
    ),
    drawerFrame(t, t("admin.roles.drawer")),
  );
}

function roleBody(t: Translate, d: RoleDetailView): Html {
  return fragment(
    FormSection(
      { title: t("admin.details") },
      h(
        "div",
        { class: "fc-detail-grid" },
        DetailField({ label: t("admin.roles.source"), value: d.role.source }),
        DetailField({ label: t("admin.roles.client_managed"), value: yesNo(t, d.role.clientManaged) }),
        DetailField({ label: t("admin.roles.description"), value: d.role.description, span: true }),
      ),
    ),
    FormSection(
      { title: t("admin.roles.permissions") },
      d.permissions.length === 0
        ? h("p", { class: "fc-muted text-sm" }, t("admin.roles.no_permissions"))
        : h("ul", { class: "flex flex-col gap-1", id: "admin-role-permissions" }, ...d.permissions.map((perm) => h("li", { class: "fc-code" }, perm))),
    ),
  );
}

function roleDrawer(t: Translate, d: RoleDetailView): Html {
  return DrawerContent(
    {
      id: DRAWER_ID,
      signal: DRAWER_SIGNAL,
      label: t("admin.roles.drawer"),
      title: d.role.displayName,
      subtitle: d.role.name,
      bodyId: DRAWER_BODY_ID,
      footer: closeButton(t),
    },
    roleBody(t, d),
  );
}

function roleRecord(t: Translate, d: RoleDetailView): Html {
  return fragment(PageHeader({ title: d.role.displayName, subtitle: d.role.name }), roleBody(t, d));
}

/** The `roles` section's page: the list and, for a record, a drawer or a page of its own. */
export const rolesPage: SectionPage = {
  id: ROLES,
  required: ["listAdminRoles", "getAdminRole"],
  routes: [
    {
      method: "GET",
      path: "/admin/roles",
      handler: async (k, v) => {
        const q = readList(v.req, v.section.path, "q");
        const d = await k.call(v, "listAdminRoles", readPage(readRole), { query: k.operationQuery(q, "q") });
        return k.list(v, v.t("admin.section.roles.title"), rolesContent(v.t, q, d.value, d.failure));
      },
    },
    {
      method: "GET",
      path: "/admin/roles/{name}",
      param: "name",
      handler: async (k, v, params) => {
        const d = await k.call(v, "getAdminRole", readRoleDetail, { path: { name: params.value } });
        const title = d.failure === undefined ? d.value.role.name : v.t("admin.roles.drawer");
        return k.record(v, params.value, title, d.failure, roleDrawer(v.t, d.value), roleRecord(v.t, d.value));
      },
    },
  ],
};
