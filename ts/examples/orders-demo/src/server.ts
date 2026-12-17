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
import { OpenApiModule, serveOperations, type DocumentSpec } from "@seroni/openapi";
import { createServerAdapter, createSqlClient } from "@seroni/runtime";
import { Events, OutboxModule, UseCaseRunner } from "@seroni/usecase";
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
  build(boot: Boot): Promise<Result<OrdersDemo, StartupError>>;
}

/**
 * The service in one linear function: the modules are declared, then built from the configuration.
 * The options are for tests: an environment, a clock and a logger of their own.
 */
export function declareOrdersDemo(
  options: Pick<AppDeclareOptions, "env" | "clock" | "logger"> = {},
): DeclaredOrdersDemo {
  const app = App.declare({
    name: "orders-demo",
    configDir: fileURLToPath(new URL("../config", import.meta.url)),
    ...options,
  });
  const database = app.module(DatabaseModule);
  app.module(OutboxModule);
  app.module({
    id: ORDERS_MIGRATION_SET.module,
    declare: (d) => d.migrations(ORDERS_MIGRATION_SET.migrations),
  });
  const http = app.module(HttpModule);
  const auth = app.module(AuthModule);
  // `openapi` and `routes` run before configuration is read
  app.module(OpenApiModule).document(ordersDocument);

  return {
    app,
    async build(boot) {
      const databases = await database.build(boot, createSqlClient);
      if (!databases.ok) return databases;
      const db = databases.value.defaultDb();
      const { ids, clock, metrics, logger } = boot;

      const signIn = auth.build(boot, {
        sessions: { database: db },
        // an access token brings its scopes, a person what the roles grant here
        permissionMapper: unionMappers(scopesMapper, byRole(roles)),
      });
      if (!signIn.ok) return signIn;

      const events = new Events(ids, clock);
      const routes = serveOperations(
        orderOperations,
        bindOrderOperations({
          db,
          runner: new UseCaseRunner({ db, clock, ids, metrics, logger }),
          placeOrder: placeOrderUseCase({ ids, events }),
          addLine: addLineUseCase({ ids, events }),
          cancelOrder: cancelOrderUseCase({ ids, events }),
          logger,
        }),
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
