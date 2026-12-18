import { FormSection, LocalTime, DetailField, PageHeader } from "@seroni/kit";
import { fragment, h, type Html } from "@seroni/views";
import { checksTable, failureAlert, instantOf, readyBadge } from "../components.ts";
import { ABOUT, type AdminFailure, type SectionPage, type Translate } from "../kernel.ts";
import { readAbout, type AboutView } from "../wire.ts";

/** The about page: the application, the environment, the start time, ready or not, and the checks. */
function aboutContent(t: Translate, a: AboutView, f: AdminFailure | undefined): Html {
  const started = instantOf(a.startedAt);
  return fragment(
    PageHeader({ title: t("admin.section.about.title"), subtitle: t("admin.about.subtitle") }),
    f !== undefined
      ? failureAlert(t, f)
      : fragment(
          FormSection(
            { title: t("admin.about.application"), card: true, actions: readyBadge(t, a.ready) },
            h(
              "div",
              { class: "fc-detail-grid", id: "admin-about" },
              DetailField({ label: t("admin.about.name"), value: a.application }),
              DetailField({ label: t("admin.about.environment"), value: a.environment }),
              DetailField({ label: t("admin.about.framework"), value: a.framework }),
              DetailField({ label: t("admin.about.started") }, LocalTime(started === undefined ? {} : { at: started })),
            ),
          ),
          FormSection({ title: t("admin.health.title") }, checksTable(t, a.checks)),
        ),
  );
}

/** The `about` section's page. */
export const aboutPage: SectionPage = {
  id: ABOUT,
  required: ["getAdminAbout"],
  routes: [
    {
      method: "GET",
      path: "/admin/about",
      handler: async (k, v) => {
        const d = await k.call(v, "getAdminAbout", readAbout);
        return k.render(v, v.t("admin.section.about.title"), [], aboutContent(v.t, d.value, d.failure));
      },
    },
  ],
};
