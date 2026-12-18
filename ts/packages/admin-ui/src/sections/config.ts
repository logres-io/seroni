import { DataTable, FilterSelect, FormSection, PageHeader, TableToolbar, TD, TR, type BadgeVariant } from "@seroni/kit";
import { fragment, h, id, type Html } from "@seroni/views";
import { badge, checksTable, emptyIf, failureAlert, readyBadge, toolbar } from "../components.ts";
import { LIST_REGION_ID } from "../ids.ts";
import { CONFIG, type AdminFailure, type SectionPage, type Translate } from "../kernel.ts";
import { readList, type ListQuery } from "../lists.ts";
import { readConfig, type ConfigView } from "../wire.ts";

/** The states a setting is in, which the `state` filter accepts. */
const CONFIG_STATES: readonly string[] = ["SET", "DEFAULT", "UNSET"];

function stateVariant(state: string): BadgeVariant {
  if (state === "SET") return "success";
  if (state === "DEFAULT") return "info";
  return "warn";
}

/** The state's own words; a state this page does not know is shown as it came. */
function stateText(t: Translate, state: string): string {
  switch (state) {
    case "SET":
      return t("admin.config.state.SET");
    case "DEFAULT":
      return t("admin.config.state.DEFAULT");
    case "UNSET":
      return t("admin.config.state.UNSET");
    default:
      return state;
  }
}

function configFilters(t: Translate, q: ListQuery): Html {
  return FilterSelect({
    name: "state",
    label: t("admin.config.state"),
    placeholder: t("admin.config.any_state"),
    selected: q.get("state"),
    autoSubmit: true,
    options: CONFIG_STATES.map((s) => ({ value: s, label: stateText(t, s) })),
  });
}

function configContent(t: Translate, q: ListQuery, c: ConfigView, f: AdminFailure | undefined): Html {
  return fragment(
    PageHeader({ title: t("admin.section.config.title"), subtitle: t("admin.config.subtitle") }),
    h(
      "div",
      { id: id(LIST_REGION_ID), class: "flex flex-col gap-4" },
      TableToolbar(toolbar(q, t("admin.config.search"), configFilters(t, q))),
      f !== undefined
        ? failureAlert(t, f)
        : fragment(
            h(
              "p",
              { class: "fc-muted text-sm", id: "admin-config-counts" },
              t("admin.config.counts", { environment: c.environment, set: c.set, defaulted: c.defaulted, unset: c.unset }),
            ),
            DataTable(
              {
                id: "admin-config",
                bodyId: "admin-config-rows",
                columns: [
                  { label: t("admin.config.key") },
                  { label: t("admin.config.module") },
                  { label: t("admin.config.state") },
                  { label: t("admin.config.source") },
                  { label: t("admin.config.value") },
                ],
                empty: emptyIf(c.settings.length === 0, t("admin.config.empty")),
              },
              ...c.settings.map((s) =>
                TR(
                  {},
                  TD({}, h("div", { class: "fc-code" }, s.key), s.description !== "" ? h("div", { class: "fc-muted text-xs" }, s.description) : null),
                  TD({}, s.module),
                  TD({}, badge(stateVariant(s.state), stateText(t, s.state))),
                  TD({ class: "text-sm" }, s.source),
                  TD(
                    { class: "fc-code" },
                    s.withheld ? h("span", { class: "fc-muted" }, t("admin.config.withheld")) : s.value !== undefined ? s.value : null,
                  ),
                ),
              ),
            ),
            FormSection({ title: t("admin.health.title"), actions: readyBadge(t, c.health.ready) }, checksTable(t, c.health.checks)),
          ),
    ),
  );
}

/** The `config` section's page: the settings, where each came from, secret status, and the health checks. */
export const configPage: SectionPage = {
  id: CONFIG,
  required: ["listAdminConfig"],
  routes: [
    {
      method: "GET",
      path: "/admin/config",
      handler: async (k, v) => {
        const q = readList(v.req, v.section.path, "state", "q");
        if (!CONFIG_STATES.includes(q.get("state"))) q.filters.delete("state");
        const query: Record<string, string> = {};
        for (const n of ["state", "q"]) {
          const val = q.get(n);
          if (val !== "") query[n] = val;
        }
        const d = await k.call(v, "listAdminConfig", readConfig, { query });
        return k.list(v, v.t("admin.section.config.title"), configContent(v.t, q, d.value, d.failure));
      },
    },
  ],
};
