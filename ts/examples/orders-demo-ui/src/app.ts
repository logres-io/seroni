import {
  App,
  err,
  instantToMillis,
  memoryEnvironment,
  memoryFileSystem,
  startupError,
  type Boot,
  type Declaring,
  type Logger,
  type Result,
  type StartupError,
  type Clock,
} from "@seroni/core";
import { AdminPages } from "@seroni/admin-ui";
import { HttpModule, type HttpServing } from "@seroni/http";
import { serveOperations } from "@seroni/openapi";
import { createServerAdapter } from "@seroni/runtime";
import { UiModule } from "@seroni/ui";
import { adminRoutes, declareDemoAdmin, demoAdministrator } from "./admin.ts";
import { Store, ordersRoutes, shell } from "./orders/index.ts";

export const APP_NAME = "orders-demo-ui";

/** What a test may set: the environment name, the port (and so the origin the same-origin check compares), a clock and a logger. */
export interface DemoOptions {
  /** `local` for the server; a test says `test`. */
  readonly appEnv?: string;
  /** The port the server listens on; `0` for a test, which never listens. */
  readonly port: number;
  readonly clock?: Clock;
  readonly logger?: Logger;
}

export interface DeclaredDemo {
  readonly app: Declaring;
  /** The store the pages and the admin section read: a test adds orders to it. */
  readonly store: () => Store | undefined;
  build(boot: Boot): Result<HttpServing, StartupError>;
}

/**
 * The demo in one linear function: the orders pages, the admin pages and their section, over an in-memory store,
 * with the demo's administrator as every request's Context. It needs no database and no configuration file; it
 * binds 127.0.0.1.
 */
export function declareDemo(options: DemoOptions): DeclaredDemo {
  const app = App.declare({
    name: APP_NAME,
    fs: memoryFileSystem({}),
    env: memoryEnvironment({
      APP_ENV: options.appEnv ?? "local",
      HTTP_HOST: "127.0.0.1",
      HTTP_PORT: String(options.port),
    }),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.logger !== undefined ? { logger: options.logger } : {}),
  });
  const http = app.module(HttpModule);
  const ui = app.module(UiModule);
  const admin = declareDemoAdmin();
  let made: Store | undefined;
  return {
    app,
    store: () => made,
    build(boot) {
      const built = ui.build(boot, { views: { titleSuffix: " - Orders demo", shell } });
      if (!built.ok) return built;
      const store = Store.seeded(new Date(instantToMillis(boot.clock.now())));
      made = store;
      const bound = admin.build(boot);
      if (!bound.ok) return bound;
      const pages = AdminPages.create(built.value, admin, { operations: bound.value, backTo: "/orders" });
      if (!pages.ok) return err(startupError([{ module: "admin-ui", message: pages.error }]));
      const served = serveOperations(admin.operations, bound.value);
      if (!served.ok) return served;
      return http.build(boot, {
        adapter: createServerAdapter(),
        routes: [
          ...built.value.routes(),
          ...ordersRoutes({ views: built.value.views, store, clock: boot.clock, publicBaseUrl: `http://127.0.0.1:${options.port}` }),
          ...served.value,
          ...pages.value.routes(),
          ...adminRoutes(pages.value, store),
        ],
        resolver: demoAdministrator,
      });
    },
  };
}
