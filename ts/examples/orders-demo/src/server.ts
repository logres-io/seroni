import {
  ClientId,
  HealthRegistry,
  Ids,
  MemoryMetrics,
  PrincipalId,
  createContext,
  err,
  noopLogger,
  ok,
  permission,
  serviceError,
  systemClock,
  type Clock,
  type Logger,
  type Metrics,
  type Result,
  type StartupError,
} from "@seroni/core";
import { runMigrations, type Db } from "@seroni/db";
import {
  compileApp,
  healthRoutes,
  metricsRoutes,
  scope,
  type CompiledHttpApp,
  type ContextResolver,
  type ListeningServer,
} from "@seroni/http";
import { createServerAdapter } from "@seroni/runtime";
import { Events, OUTBOX_MIGRATION_SET, UseCaseRunner } from "@seroni/usecase";
import { orderRoutes } from "./api/routes.ts";
import { addLineUseCase, cancelOrderUseCase, placeOrderUseCase } from "./app/usecases.ts";
import { ORDERS_MIGRATION_SET } from "./migrations.ts";

/**
 * Simple header-based test/demo ContextResolver reading `X-Client-Id`, `X-Principal-Id`,
 * and comma-separated `X-Permissions`.
 */
export function headerContextResolver(): ContextResolver {
  return {
    async resolve(req, correlationId) {
      const rawClient = req.headers.get("X-Client-Id");
      if (!rawClient) {
        return err(serviceError(401, "UNAUTHENTICATED", "missing X-Client-Id header"));
      }
      const clientRes = ClientId.parse(rawClient);
      if (!clientRes.ok) {
        return err(serviceError(401, "UNAUTHENTICATED", "invalid X-Client-Id header"));
      }
      const rawPrincipal = req.headers.get("X-Principal-Id") ?? "usr_demo";
      const rawPerms = req.headers.get("X-Permissions") ?? "orders:orders:read,orders:orders:write";
      const perms = rawPerms
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0)
        .map((p) => permission(p));
      return ok(
        createContext({
          client: clientRes.value,
          correlation: correlationId,
          principal: {
            id: PrincipalId.of(rawPrincipal),
            kind: "user",
            permissions: perms,
          },
        }),
      );
    },
  };
}

export interface BuildOrdersAppOptions {
  readonly db: Db;
  readonly resolver?: ContextResolver;
  readonly clock?: Clock;
  readonly ids?: Ids;
  readonly metrics?: Metrics;
  readonly logger?: Logger;
}

export interface OrdersDemoApp {
  readonly httpApp: CompiledHttpApp;
  readonly health: HealthRegistry;
  readonly metrics: Metrics;
  readonly runner: UseCaseRunner;
  listen(port?: number, host?: string): Promise<Result<ListeningServer, StartupError>>;
}

export async function migrateOrdersDemo(db: Db): Promise<Result<void, StartupError>> {
  const res = await runMigrations(db, [OUTBOX_MIGRATION_SET, ORDERS_MIGRATION_SET]);
  if (!res.ok) return res;
  return ok(undefined);
}

export function buildOrdersApp(opts: BuildOrdersAppOptions): Result<OrdersDemoApp, StartupError> {
  const clock = opts.clock ?? systemClock();
  const ids = opts.ids ?? new Ids(clock);
  const metrics = opts.metrics ?? new MemoryMetrics();
  const logger = opts.logger ?? noopLogger();
  const health = new HealthRegistry();
  health.add("database:main", "critical", async () => {
    const p = await opts.db._client.ping();
    return p.ok ? { status: "up" } : { status: "down", reason: p.error.kind };
  });

  const events = new Events(ids, clock);
  const runner = new UseCaseRunner({ db: opts.db, clock, ids, metrics, logger });
  const deps = {
    db: opts.db,
    runner,
    placeOrder: placeOrderUseCase({ ids, events }),
    addLine: addLineUseCase({ ids, events }),
    cancelOrder: cancelOrderUseCase({ ids, events }),
  };

  let compiledApp: CompiledHttpApp | undefined;
  const routes = [
    ...healthRoutes({
      health,
      isDraining: () => compiledApp?.isDraining() ?? false,
    }),
    ...metricsRoutes({ metrics }),
    ...scope({ prefix: "/api", auth: { context: true } }, orderRoutes(deps)),
  ];

  const appRes = compileApp({
    routes,
    resolver: opts.resolver ?? headerContextResolver(),
    clock,
    ids,
    metrics,
    logger,
  });
  if (!appRes.ok) return appRes;
  compiledApp = appRes.value;

  return ok({
    httpApp: compiledApp,
    health,
    metrics,
    runner,
    async listen(port = 0, host = "127.0.0.1") {
      const adapter = createServerAdapter();
      return adapter.listen(compiledApp!.handler, { host, port });
    },
  });
}
