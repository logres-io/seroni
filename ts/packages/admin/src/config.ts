import type { ApplicationCode, Boot, Permission, SettingStatus, SettingType } from "@seroni/core";
import { err, ok, serviceError } from "@seroni/core";
import { Arr, Bool, Enum, Int32, Opt, Rec, Str, bind, operation, type BoundOperation } from "@seroni/openapi";
import type { Static } from "@seroni/schema";
import { adminPermission, adminSection, type AdminSection } from "./section.ts";
import { AdminCheck, checksOf } from "./wire.ts";

const State = Enum(["SET", "DEFAULT", "UNSET"]);

export const AdminConfigSetting = Rec("AdminConfigSetting", {
  key: Str(),
  module: Str(),
  type: Str(),
  secret: Bool(),
  required: Bool(),
  state: State,
  source: Str(),
  value: Opt(Str()),
  withheld: Bool(),
  description: Opt(Str()),
});
export type AdminConfigSetting = Static<typeof AdminConfigSetting>;

export const AdminHealth = Rec("AdminHealth", { ready: Bool(), checks: Arr(AdminCheck) });
export type AdminHealth = Static<typeof AdminHealth>;

export const AdminConfig = Rec("AdminConfig", {
  environment: Str(),
  total: Int32(),
  set: Int32(),
  defaulted: Int32(),
  unset: Int32(),
  settings: Arr(AdminConfigSetting),
  health: AdminHealth,
});
export type AdminConfig = Static<typeof AdminConfig>;

export interface ConfigSectionOptions {
  /** Withhold every value: the section then shows state and source only. */
  readonly withoutValues?: boolean;
}

export function configView(application: ApplicationCode): Permission {
  return adminPermission(application, "config", "view");
}

const TYPE_TEXT: Readonly<Record<SettingType, string>> = {
  string: "a string",
  secret: "a string",
  integer: "an integer",
  long: "an integer",
  boolean: "true or false",
  duration: "a duration such as 500ms, 30s, 5m, 2h, 1d or PT30S",
  stringList: "a list of strings (YAML list, or comma-separated text)",
  enum: "one of the declared values",
};

const URL_RE = /^((?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/)(.*)$/is;

/** Takes the user info, query and fragment off every URL of the text: each can carry a credential. */
export function withoutUrlSecrets(text: string): string {
  return text
    .split(",")
    .map((part) => {
      const m = URL_RE.exec(part);
      if (m === null) return part;
      const rest = (m[2] as string).split(/[?#]/, 1)[0] as string;
      const slash = rest.indexOf("/");
      const authority = slash < 0 ? rest : rest.slice(0, slash);
      return `${m[1] as string}${authority.slice(authority.lastIndexOf("@") + 1)}${slash < 0 ? "" : rest.slice(slash)}`;
    })
    .join(",");
}

export function settingViewOf(s: SettingStatus, values: boolean): AdminConfigSetting {
  return {
    key: s.key,
    module: s.module,
    type: TYPE_TEXT[s.type],
    secret: s.secret,
    required: s.required,
    state: s.state,
    source: s.source,
    ...(values && s.value !== undefined ? { value: withoutUrlSecrets(s.value) } : {}),
    withheld: s.withheld || (!values && s.value !== undefined),
    ...(s.description !== "" ? { description: s.description } : {}),
  };
}

/** The keys of the database and Redis instance sections are not declared settings (contract section 10). */
function declared(all: readonly SettingStatus[]): readonly SettingStatus[] {
  return all.filter((s) => !s.key.includes(".instances."));
}

export interface ConfigAdmin {
  readonly section: AdminSection;
  bind(boot: Boot): readonly BoundOperation[];
}

/** The `config` section: the settings the application declares and where each value came from. */
export function configAdmin(application: ApplicationCode, options: ConfigSectionOptions = {}): ConfigAdmin {
  const values = options.withoutValues !== true;
  const view = configView(application);
  const list = operation({
    id: "listAdminConfig",
    method: "GET",
    path: "/api/admin/config",
    summary: "The application's settings, where they came from, and secret status",
    tags: ["admin"],
    auth: { context: true, permission: view },
    query: { state: Opt(State), secret: Opt(Bool()), q: Opt(Str()) },
    response: AdminConfig,
  });
  const get = operation({
    id: "getAdminConfigSetting",
    method: "GET",
    path: "/api/admin/config/{key}",
    summary: "One setting",
    tags: ["admin"],
    auth: { context: true, permission: view },
    params: { key: Str() },
    response: AdminConfigSetting,
    errors: [{ status: 404, code: "SETTING_NOT_FOUND", message: "no such setting is declared" }],
  });
  return {
    section: adminSection({
      id: "config",
      title: "Configuration",
      path: "/admin/config",
      permission: view,
      icon: "i-lucide-sliders-horizontal",
      description: "The settings the application runs with, where they came from, and secret status.",
      operations: [list, get],
    }),
    bind(boot: Boot): readonly BoundOperation[] {
      const all = declared(boot.config.statuses());
      const count = (state: string): number => all.filter((s) => s.state === state).length;
      const opts = { logger: boot.logger, module: "admin" };
      return [
        bind(
          list,
          async ({ query }) => {
            const needle = query.q?.toLowerCase();
            const settings = all
              .filter(
                (s) =>
                  (query.state === undefined || s.state === query.state) &&
                  (query.secret === undefined || s.secret === query.secret) &&
                  (needle === undefined ||
                    s.key.toLowerCase().includes(needle) ||
                    s.module.toLowerCase().includes(needle)),
              )
              .map((s) => settingViewOf(s, values));
            const report = await boot.health.check();
            return ok({
              environment: boot.appEnv,
              total: settings.length,
              set: count("SET"),
              defaulted: count("DEFAULT"),
              unset: count("UNSET"),
              settings,
              health: { ready: report.ready, checks: checksOf(report) },
            });
          },
          opts,
        ),
        bind(
          get,
          ({ params }) => {
            const s = all.find((x) => x.key === params.key);
            return s === undefined
              ? err(serviceError(404, "SETTING_NOT_FOUND", `no setting '${params.key}' is declared`))
              : ok(settingViewOf(s, values));
          },
          opts,
        ),
      ];
    },
  };
}
