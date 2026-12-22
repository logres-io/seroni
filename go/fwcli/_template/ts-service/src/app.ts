import { fileURLToPath } from "node:url";
import { declareAdmin } from "@seroni/admin";
import { AdminPages } from "@seroni/admin-ui";
import { adminDefinitions } from "@seroni/admin/platform";
import {
  AuthModule,
  authSecurity,
  byRole,
  scopesMapper,
  sessionOfRequest,
  sessionOperations,
  unionMappers,
  type AuthBuilt,
} from "@seroni/auth";
import {
  App,
  ApplicationCode,
  err,
  ok,
  startupError,
  type AppDeclareOptions,
  type Boot,
  type Declaring,
  type Result,
  type StartupError,
} from "@seroni/core";
import { DatabaseModule, type Db } from "@seroni/db";
import { HttpModule, redirect, route, type HttpServing } from "@seroni/http";
import { LocaleResolver, kitBundle, loadCatalogs, type Bundle } from "@seroni/i18n";
import { appShell, type AppShellProps } from "@seroni/kit";
import { FlowCatalystModule, type DefinitionsCatalog, type FlowCatalystBuilt, type RoleDef } from "@seroni/logres";
import { OpenApiModule, serveOperations, type DocumentSpec } from "@seroni/openapi";
import { createServerAdapter, createSqlClient } from "@seroni/runtime";
import { UiModule, shellUser, shellUserOfContext, type Ui } from "@seroni/ui";
import { Events, OutboxModule, UseCaseRunner } from "@seroni/usecase";
import type { ShellComponent } from "@seroni/views";
import { bindSampleItemsAdmin, sampleItemsAdminPage, sampleItemsAdminSection } from "./sample-items/admin.ts";
import { bindSampleItemOperations, sampleItemOperations } from "./sample-items/api.ts";
import {
  MANAGE_PERMISSION,
  READ_PERMISSION,
  SAMPLE_ITEM_CLOSED,
  SAMPLE_ITEM_FLAGGED,
  SAMPLE_ITEM_OPENED,
} from "./sample-items/domain.ts";
import { SampleItemsModule } from "./sample-items/module.ts";
import { LIST_PATH, sampleItemFlashes, sampleItemPages } from "./sample-items/pages.ts";
import { REVIEW_ENDPOINT, registerReview } from "./sample-items/review.ts";
import { sampleItemUseCases, type SampleItemUseCases } from "./sample-items/usecases.ts";

/** The application's code on the Logres platform: its permissions, events and roles start with it. */
export const APPLICATION_CODE = "sample-app";

/**
 * The values that are the same in every deployment (env-files contract section 6): the lowest source the
 * application controls, below .env, .env.local and the environment, so a deployment can still change each.
 * Keys are those of `config-schema`; a secret has no default.
 */
const APPLICATION_DEFAULTS: Readonly<Record<string, string>> = {
  "logres.application": APPLICATION_CODE,
};

/** The application's name as people read it. */
export const TITLE = "Sample Title";

/** The version of the API document, and the one the shell shows. */
const API_VERSION = "1";

/** The admin area: the framework's about and configuration sections, and the application's own. */
export const admin = declareAdmin({
  application: ApplicationCode.of(APPLICATION_CODE),
  config: true,
  sections: [sampleItemsAdminSection],
});

const ownRoles: readonly RoleDef[] = [
  {
    name: "viewer",
    displayName: "Viewer",
    description: "Reads the sample items.",
    permissions: [READ_PERMISSION],
    clientManaged: true,
  },
  {
    name: "editor",
    displayName: "Editor",
    description: "Opens and closes sample items.",
    permissions: [READ_PERMISSION, MANAGE_PERMISSION],
    clientManaged: true,
  },
];

/** The permissions the admin sections need, and the role `admin` that grants each of them. */
const forAdmin = adminDefinitions(admin, { declared: { roles: ownRoles } });

/**
 * The application's roles. The sign-in maps a person's platform roles to these permissions and `sync`
 * declares them to the platform, both from this list. No role grants a wildcard.
 */
export const roles: readonly RoleDef[] = [...ownRoles, ...forAdmin.roles];

/**
 * What the platform is told about this application, in code: the event types the use cases write (the
 * platform refuses an event whose type it does not know) and the roles. `sync` sends them at deploy
 * time. The review timer needs no subscription: the application's service account signs its delivery.
 */
export const definitions: Omit<DefinitionsCatalog, "application"> = {
  eventTypes: [
    { code: SAMPLE_ITEM_OPENED, name: "Sample item opened", description: "A sample item was opened." },
    { code: SAMPLE_ITEM_CLOSED, name: "Sample item closed", description: "A sample item was closed." },
    {
      code: SAMPLE_ITEM_FLAGGED,
      name: "Sample item flagged",
      description: "A sample item was still open when its review was due.",
    },
  ],
  permissions: forAdmin.permissions,
  roles,
};

/** The OpenAPI document, `web/openapi.json`. The declarations are values: it needs no configuration. */
export const apiDocument: DocumentSpec = {
  info: { title: APPLICATION_CODE, version: API_VERSION },
  operations: [...sampleItemOperations, ...admin.operations, ...sessionOperations],
  security: authSecurity,
};

/** A person's platform roles (`sample-app:<name>`) grant what the list above says; a token brings its scopes. */
export const permissionMapper = unionMappers(
  scopesMapper,
  byRole(Object.fromEntries(roles.map((role) => [`${APPLICATION_CODE}:${role.name}`, role.permissions]))),
);

/**
 * The shell around every page: the navigation, in the request's language, and the signed-in person.
 * Sign Out posts the form with Datastar: `/auth/logout` is a JSON operation that ends the session and
 * answers `{loggedOut, endSessionUrl}`, which arrive as signals, and the effect sends the browser to the
 * platform's end-session address (or home when there is none). The expressions are constants.
 */
function shellOf(bundle: Bundle, locales: LocaleResolver): ShellComponent {
  return appShell((req, ctx): AppShellProps | undefined => {
    // the name and email of the session the resolver read; a token carries only the principal id
    const user = shellUser(sessionOfRequest(req)?.principal) ?? shellUserOfContext(ctx);
    if (user === undefined) return undefined;
    const t = bundle.messages(locales.resolve(req));
    const path = new URL(req.url).pathname;
    return {
      logoHref: LIST_PATH,
      nav: [
        {
          items: [
            {
              label: t.t("sampleitem.list.title"),
              href: LIST_PATH,
              icon: "list",
              current: path === LIST_PATH || path.startsWith(`${LIST_PATH}/`),
            },
            { label: t.t("app.nav.admin"), href: "/admin", icon: "settings" },
          ],
        },
      ],
      user,
      version: API_VERSION,
      profileHref: "",
      signOutAction: "/auth/logout",
      signOutAttrs: {
        "data-signals__ifmissing": "{loggedOut: false, endSessionUrl: ''}",
        "data-on:submit__prevent": "@post(el.action, {contentType: 'json'})",
        "data-effect": "$loggedOut && window.location.assign($endSessionUrl || '/')",
      },
    };
  });
}

export interface Service {
  readonly db: Db;
  readonly runner: UseCaseRunner;
  readonly sampleItemCases: SampleItemUseCases;
  readonly platform: FlowCatalystBuilt;
  readonly auth: AuthBuilt;
  readonly ui: Ui;
  readonly http: HttpServing;
}

export interface DeclaredService {
  readonly app: Declaring;
  build(boot: Boot): Promise<Result<Service, StartupError>>;
}

/**
 * The service in one linear function: the modules are declared (their settings and migrations), then
 * built from the checked configuration, each from the values of the ones before it. The options are
 * for tests: an environment and a clock of their own.
 */
export function declareService(options: Pick<AppDeclareOptions, "env" | "clock" | "logger"> = {}): DeclaredService {
  const app = App.declare({
    name: APPLICATION_CODE,
    // .env and .env.local sit beside package.json, whatever the working directory is
    configDir: fileURLToPath(new URL("..", import.meta.url)),
    defaults: APPLICATION_DEFAULTS,
    ...options,
  });
  const database = app.module(DatabaseModule);
  app.module(OutboxModule);
  const auth = app.module(AuthModule);
  const flowcatalyst = app.module(FlowCatalystModule);
  const http = app.module(HttpModule);
  const uiModule = app.module(UiModule);
  app.module(SampleItemsModule);
  // `openapi` and `routes` run before configuration is read
  app.module(OpenApiModule).document(apiDocument);

  return {
    app,
    async build(boot) {
      // Connects and applies the migrations of every module above.
      const databases = await database.build(boot, createSqlClient);
      if (!databases.ok) return databases;
      const db = databases.value.defaultDb();

      const platform = flowcatalyst.build(boot, { definitions, db });
      if (!platform.ok) return platform;
      const { receivers } = platform.value;

      const { ids, clock, metrics, logger } = boot;
      const runner = new UseCaseRunner({ db, clock, ids, metrics, logger });
      const sampleItemCases = sampleItemUseCases({
        ids,
        clock,
        events: new Events(ids, clock),
        reviewTarget: receivers.dispatchTarget(REVIEW_ENDPOINT),
      });
      registerReview(receivers, { db, runner, useCases: sampleItemCases });

      const signIn = auth.build(boot, { sessions: { database: db }, permissionMapper });
      if (!signIn.ok) return signIn;

      // The pages: the shell, the login a lapsed session is sent to, the flash messages and the words.
      const words = await loadCatalogs(fileURLToPath(new URL("../i18n", import.meta.url)));
      if (!words.ok) return err(startupError([{ module: "ui", message: words.error }]));
      const bundle = kitBundle().with(words.value);
      const locales = new LocaleResolver({ supported: ["en"] });
      const ui = uiModule.build(boot, {
        views: {
          titleSuffix: ` - ${TITLE}`,
          shell: shellOf(bundle, locales),
          login: { path: "/auth/login" },
          flashes: sampleItemFlashes,
          locales: { resolver: locales, bundle },
        },
      });
      if (!ui.ok) return ui;

      // The admin area: the framework's operations and pages, and the sample items' section.
      const adminArea = admin.build(boot);
      if (!adminArea.ok) return adminArea;
      const sampleItemsAdmin = bindSampleItemsAdmin({ db, logger });
      const routes = serveOperations(
        [...sampleItemOperations, ...admin.operations],
        [...bindSampleItemOperations({ db, runner, useCases: sampleItemCases, logger }), ...sampleItemsAdmin, ...adminArea.value],
      );
      if (!routes.ok) return routes;
      const adminPages = AdminPages.create(ui.value, admin, {
        operations: [...sampleItemsAdmin, ...adminArea.value],
        backTo: LIST_PATH,
      });
      if (!adminPages.ok) return err(startupError([{ module: "admin-ui", message: adminPages.error }]));

      const serving = http.build(boot, {
        adapter: createServerAdapter(),
        routes: [
          ...routes.value,
          route({ method: "GET", path: "/", handler: () => redirect(LIST_PATH) }),
          ...sampleItemPages({ db, runner, useCases: sampleItemCases, ui: ui.value, logger }),
          sampleItemsAdminPage({ db, logger, ui: ui.value, pages: adminPages.value }),
          ...adminPages.value.routes(),
          ...ui.value.routes(),
          ...signIn.value.routes,
          ...platform.value.routes,
        ],
        resolver: signIn.value.resolver,
        globalMiddleware: signIn.value.globalMiddleware,
      });
      if (!serving.ok) return serving;
      return ok({ db, runner, sampleItemCases, platform: platform.value, auth: signIn.value, ui: ui.value, http: serving.value });
    },
  };
}
