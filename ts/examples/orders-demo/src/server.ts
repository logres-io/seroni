import { fileURLToPath } from "node:url";
import {
  AuthModule,
  authSecurity,
  byRole,
  scopesMapper,
  sessionOperations,
  unionMappers,
  type AuthBuilt,
} from "@seroni/auth";
import {
  App,
  ok,
  type AppDeclareOptions,
  type Boot,
  type Declaring,
  type Result,
  type StartupError,
} from "@seroni/core";
import { DatabaseModule, type Db } from "@seroni/db";
import { HttpModule, type HttpServing } from "@seroni/http";
import { FlowCatalystModule } from "@seroni/logres";
import type { AdminPlatformPort } from "@seroni/admin/platform";
import { OpenApiModule, serveOperations, type DocumentSpec } from "@seroni/openapi";
import { createServerAdapter, createSqlClient } from "@seroni/runtime";
import { Events, OutboxModule, UseCaseRunner } from "@seroni/usecase";
import { bindOrdersAdmin, ordersAdmin, ordersAdminDocument, platformParts } from "./admin.ts";
import { bindOrderOperations, orderOperations } from "./api/routes.ts";
import { addLineUseCase, cancelOrderUseCase, placeOrderUseCase } from "./app/usecases.ts";
import { ORDERS_MANAGE, ORDERS_READ } from "./domain/orders.ts";
import { ORDERS_MIGRATION_SET } from "./migrations.ts";

/** The demo's OpenAPI document: conformance/openapi/orders-demo.json, byte for byte. */
export const ordersDocument: DocumentSpec = {
  info: { title: "orders-demo", version: "1" },
  operations: [...orderOperations, ...sessionOperations],
  security: authSecurity,
};

/** What each platform role of the demo grants. */
const roles = {
  "orders-demo:clerk": [ORDERS_READ, ORDERS_MANAGE],
  "orders-demo:viewer": [ORDERS_READ],
};

export interface OrdersDemo {
  readonly db: Db;
  readonly auth: AuthBuilt;
  readonly http: HttpServing;
}

export interface DeclaredOrdersDemo {
  readonly app: Declaring;
  /** `platform` is the connection the platform sections read; the demo's own (`logres.*`) when left out. */
  build(boot: Boot, options?: { readonly platform?: AdminPlatformPort }): Promise<Result<OrdersDemo, StartupError>>;
}

export interface OrdersDemoOptions extends Pick<AppDeclareOptions, "env" | "clock" | "logger"> {
  /**
   * Serves the whole admin area too, and its document is `ordersAdminDocument`
   * (conformance/openapi/orders-demo-admin.json); without it the demo is the orders API alone.
   */
  readonly admin?: boolean;
}

/**
 * The service in one linear function: the modules are declared, then built from the configuration.
 * The options are for tests: an environment, a clock and a logger of their own.
 */
export function declareOrdersDemo(options: OrdersDemoOptions = {}): DeclaredOrdersDemo {
  const { admin, ...appOptions } = options;
  const app = App.declare({
    name: "orders-demo",
    // .env and .env.local sit beside package.json, whatever the working directory is
    configDir: fileURLToPath(new URL("..", import.meta.url)),
    ...appOptions,
  });
  const database = app.module(DatabaseModule);
  app.module(OutboxModule);
  app.module({
    id: ORDERS_MIGRATION_SET.module,
    declare: (d) => d.migrations(ORDERS_MIGRATION_SET.migrations),
  });
  const http = app.module(HttpModule);
  const auth = app.module(AuthModule);
  const platformModule = admin === true ? app.module(FlowCatalystModule) : undefined;
  // `openapi` and `routes` run before configuration is read
  app.module(OpenApiModule).document(admin === true ? ordersAdminDocument : ordersDocument);

  return {
    app,
    async build(boot, buildOptions = {}) {
      const databases = await database.build(boot, createSqlClient);
      if (!databases.ok) return databases;
      const db = databases.value.defaultDb();
      const { ids, clock, metrics, logger } = boot;

      const signIn = auth.build(boot, {
        sessions: { database: db },
        // an access token brings its scopes, a person what the roles grant here
        permissionMapper: unionMappers(
          scopesMapper,
          byRole(admin === true ? { ...roles, "orders-demo:admin": ordersAdmin.permissions() } : roles),
        ),
      });
      if (!signIn.ok) return signIn;

      const events = new Events(ids, clock);
      // the admin area: the framework's operations, the platform's sections and the orders overview
      const adminOperations = [];
      if (admin === true && platformModule !== undefined) {
        const platform = buildOptions.platform ?? (() => {
          const built = platformModule.build(boot, { db });
          return built.ok ? built.value.platform : built;
        })();
        if ("ok" in platform) return platform;
        const framework = ordersAdmin.build(boot);
        if (!framework.ok) return framework;
        adminOperations.push(...framework.value, ...bindOrdersAdmin({ db, logger }));
        for (const part of platformParts) {
          const bound = part.bind(platform, logger);
          if (!bound.ok) return bound;
          adminOperations.push(...bound.value);
        }
      }
      const routes = serveOperations(
        admin === true ? [...orderOperations, ...ordersAdmin.operations] : orderOperations,
        [
          ...adminOperations,
          ...bindOrderOperations({
          db,
          runner: new UseCaseRunner({ db, clock, ids, metrics, logger }),
          placeOrder: placeOrderUseCase({ ids, events }),
          addLine: addLineUseCase({ ids, events }),
          cancelOrder: cancelOrderUseCase({ ids, events }),
          logger,
        }),
        ],
      );
      if (!routes.ok) return routes;

      const serving = http.build(boot, {
        adapter: createServerAdapter(),
        routes: [...routes.value, ...signIn.value.routes],
        resolver: signIn.value.resolver,
        globalMiddleware: signIn.value.globalMiddleware,
      });
      return serving.ok ? ok({ db, auth: signIn.value, http: serving.value }) : serving;
    },
  };
}
