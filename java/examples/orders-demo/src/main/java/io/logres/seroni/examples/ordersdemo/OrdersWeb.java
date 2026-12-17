package io.logres.seroni.examples.ordersdemo;

import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.auth.Auth;
import io.logres.seroni.auth.LoginFailureHandler;
import io.logres.seroni.auth.PermissionMapper;
import io.logres.seroni.auth.SessionStore;
import io.logres.seroni.auth.database.DatabaseSessionStore;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.examples.ordersdemo.Commands.AddLine;
import io.logres.seroni.examples.ordersdemo.Commands.CancelOrder;
import io.logres.seroni.examples.ordersdemo.Commands.PlaceOrder;
import io.logres.seroni.examples.ordersdemo.OrdersApi.OrderSummaryView;
import io.logres.seroni.examples.ordersdemo.OrdersApi.OrderView;
import io.logres.seroni.examples.ordersdemo.OrdersApi.Page;
import io.logres.seroni.flowcatalyst.FlowCatalyst;
import io.logres.seroni.flowcatalyst.PlatformAdmin;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.Spa;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.http.ratelimit.KeyResolvers;
import io.logres.seroni.http.ratelimit.MemoryRateLimiter;
import io.logres.seroni.http.ratelimit.RateLimit;
import io.logres.seroni.http.ratelimit.RateLimitPolicy;
import io.logres.seroni.mcp.Mcp;
import io.logres.seroni.mcp.McpTool;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCases;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.function.UnaryOperator;

/**
 * The orders demo as a web application: the write path of {@link OrdersDemo}, the HTTP server,
 * sessions and login against the platform, the typed orders API and the single-page application
 * built from {@code ui/apps/orders} ({@link #spa()}), the admin area, and the orders operations as
 * tools for agents. {@code java -jar ... openapi --out web/openapi.json} writes its OpenAPI
 * document, and {@code mcp-tools --out web/mcp-tools.json} its tool list, without a database or
 * configuration.
 */
public final class OrdersWeb {

  /** The application code. */
  static final ApplicationCode APPLICATION = new ApplicationCode("orders-demo");

  /** Who may read the orders admin overview. */
  public static final String ADMIN_VIEW = "orders-demo:admin:orders:view";

  /**
   * The orders overview in the admin area.
   *
   * @param open orders still open
   * @param cancelled cancelled orders
   * @param openTotalCents the sum of the open orders, in cents
   */
  public record OrdersOverview(int open, int cancelled, long openTotalCents) {}

  /** {@code GET /api/admin/orders/overview}. */
  public static final Operation<NoBody, OrdersOverview> ADMIN_OVERVIEW =
      Operation.get("/api/admin/orders/overview", OrdersOverview.class)
          .id("getAdminOrdersOverview")
          .summary("Count the client's orders by status")
          .tag("admin")
          .permission(ADMIN_VIEW)
          .build();

  /** The demo's own admin section. */
  static final AdminSection ORDERS_ADMIN_SECTION =
      AdminSection.of("orders", "Orders overview", "/admin/orders", ADMIN_VIEW)
          .icon("i-lucide-chart-no-axes-column")
          .description("How many orders are open and cancelled.")
          .serving(ADMIN_OVERVIEW);

  /**
   * The orders operations an agent may use as MCP tools (MCP contract). Each is the HTTP operation
   * itself, with its permission: an agent whose role grants {@code orders:order:read} sees the two
   * reading tools and no other.
   */
  static final List<McpTool> MCP_TOOLS =
      List.of(
          McpTool.of(
              OrdersApi.LIST,
              "list_orders",
              "List the client's orders as summaries, in the order they were placed, optionally only those with one status. "
                  + "When the answer has a nextCursor, pass it as after to read the next page."),
          McpTool.of(OrdersApi.GET, "get_order", "Read one order with its lines and its total, by the order's id."),
          McpTool.of(
                  OrdersApi.PLACE,
                  "place_order",
                  "Place a new, empty order for a customer. Returns the order; add its lines with add_order_line.")
              .writes(),
          McpTool.of(
                  OrdersApi.ADD_LINE,
                  "add_order_line",
                  "Add a line to an open order: a SKU, a quantity and a unit price in cents. Returns the order with its new total.")
              .writes(),
          McpTool.of(
                  OrdersApi.CANCEL,
                  "cancel_order",
                  "Cancel an open order, with a reason. A cancelled order cannot be opened again.")
              .destructive());

  /**
   * Services constructed for the running web application.
   *
   * @param core the orders write-path services
   * @param http the HTTP server
   * @param auth the auth service
   * @param sessions the backing session store
   * @param flowCatalyst the FlowCatalyst platform integration
   */
  public record Services(
      OrdersDemo.Services core,
      Http.Server http,
      Auth.Service auth,
      SessionStore sessions,
      FlowCatalyst.Service flowCatalyst) {}

  private record Declared(
      App app,
      Mcp.Declared mcp,
      Admin.Declared admin,
      PlatformAdmin.EventTypesAndRoles eventTypesAndRoles,
      PlatformAdmin.Users users,
      PlatformAdmin.Activity activity) {}

  private OrdersWeb() {}

  /**
   * The SPA as served: the jar's {@code fw-spa} directory under the strict policy (the Vite build's
   * output, {@code web/dist}, copied under {@code fw-spa} by this module's pom; script hashes are
   * read from {@code csp-hashes.json}).
   *
   * @return the SPA
   */
  static Spa spa() {
    return Spa.classpath("fw-spa").build();
  }

  /**
   * Declares the complete web application without starting it (for OpenAPI / MCP checks).
   *
   * @return the declared application
   */
  public static App declare() {
    return declareAll(AppOptions.defaults()).app();
  }

  /**
   * Declares the web application without its admin area: the orders and the sessions only. This is
   * the document of the shared vector {@code conformance/openapi/orders-demo.json} (the orders-only
   * application the other frameworks build).
   *
   * @return the declared application
   */
  public static App declareWithoutAdmin() {
    App app = App.create("orders-demo");
    declareCoreWeb(app);
    return app;
  }

  private static Mcp.Declared declareCoreWeb(App app) {
    OrdersDemo.declare(app);
    Http.Declared http = Http.declare(app);
    DatabaseSessionStore.declare(app);
    Auth.declare(app);
    declareOrdersApi(http.declarer());
    return Mcp.declare(app, APPLICATION, MCP_TOOLS);
  }

  private static Declared declareAll(AppOptions options) {
    App app = App.create("orders-demo", options);
    Mcp.Declared mcp = declareCoreWeb(app);
    // The admin area (M4d/M4e): the skeleton's navigation and about, the platform-projected
    // sections, configuration, and the demo's own orders overview, in navigation order.
    Admin.Declared admin = Admin.declare(app, APPLICATION);
    FlowCatalyst.declare(app);
    PlatformAdmin.EventTypesAndRoles eventTypesAndRoles =
        PlatformAdmin.declareEventTypesAndRoles(app, APPLICATION);
    PlatformAdmin.Users users = PlatformAdmin.declareUsers(app, APPLICATION);
    PlatformAdmin.Activity activity = PlatformAdmin.declareActivity(app, APPLICATION);
    admin.config();
    admin.section(ORDERS_ADMIN_SECTION);
    return new Declared(app, mcp, admin, eventTypesAndRoles, users, activity);
  }

  /**
   * Starts the web application with the given options.
   *
   * @param options the application options
   * @return the running application
   */
  public static Running<Services> start(AppOptions options) {
    return start(options, auth -> auth);
  }

  /**
   * Starts the web application with the auth builder adjusted (the end-to-end launcher replaces
   * the sign-in rate limit: one test run signs in far more than 20 times a minute from one
   * address).
   *
   * @param options the application options
   * @param customise changes to the auth builder
   * @return the running application
   */
  public static Running<Services> start(
      AppOptions options, UnaryOperator<Auth.Builder> customise) {
    Declared declared = declareAll(options);
    return declared.app().start(boot -> build(boot, declared, customise));
  }

  private static Services build(
      Boot boot, Declared declared, UnaryOperator<Auth.Builder> customise) {
    OrdersDemo.Services core = OrdersDemo.build(boot);
    Database db = core.db();
    Http.Server http = Http.build(boot);
    Routes routes = http.routes();
    DatabaseSessionStore sessions = DatabaseSessionStore.build(boot, db);
    PermissionMapper permissions = permissionMapper();
    Auth.Service auth =
        customise
            .apply(Auth.builder(boot))
            .sessions(sessions)
            .application(APPLICATION)
            .postLogoutRedirect("/signed-out")
            // A failed sign-in lands on the SPA's page for it, not on the JSON envelope.
            .loginFailure(LoginFailureHandler.redirectTo("/sign-in-failed"))
            .permissions(permissions)
            .build()
            .mount(http);

    bindOrdersApi(routes, core);
    Mcp.builder(boot, declared.mcp())
        .instructions(
            "orders-demo holds a client's orders. An order has a customer, lines and a status, OPEN or CANCELLED; "
                + "only an open order can change. Amounts are in cents.")
        .limit(
            RateLimit.by(
                    MemoryRateLimiter.create("mcp", new RateLimitPolicy(120, Duration.ofMinutes(1), 30)),
                    KeyResolvers.principal())
                .build())
        .mount(routes);
    routes.forModule("orders-spa").spa(spa());

    declared.admin().mount(boot, routes);
    FlowCatalyst.Service fc =
        FlowCatalyst.builder(boot)
            .database(db)
            .routes(routes)
            .permissionMapping(permissions)
            .build();
    declared.eventTypesAndRoles().mount(routes, fc.client());
    declared.users().mount(routes, fc.client());
    declared.activity().mount(routes, fc.client());
    bindOrdersAdmin(routes, db);

    return new Services(core, http, auth, sessions, fc);
  }

  private static PermissionMapper permissionMapper() {
    return PermissionMapper.scopes()
        .and(
            PermissionMapper.byRole(
                Map.of(
                    "orders-demo:clerk", Set.of(OrdersApi.READ, OrdersApi.MANAGE),
                    "orders-demo:viewer", Set.of(OrdersApi.READ),
                    // the administrator: the whole admin area (admin contract section 3)
                    "orders-demo:admin", Set.of("orders-demo:admin:*:*"),
                    // an auditor looks, and changes nothing: the admin area, users, invitations,
                    // events and dispatch jobs, read-only
                    "orders-demo:auditor",
                        Set.of(
                            "orders-demo:admin:console:view",
                            "orders-demo:admin:users:view",
                            "orders-demo:admin:activity:view"))));
  }

  static void declareOrdersApi(Declarer declarer) {
    OpenApi.declare(
        declarer,
        OrdersApi.LIST,
        OrdersApi.GET,
        OrdersApi.PLACE,
        OrdersApi.ADD_LINE,
        OrdersApi.CANCEL);
    OpenApi.info(declarer, "orders-demo", "1");
  }

  static void bindOrdersApi(Routes allRoutes, OrdersDemo.Services core) {
    UseCases useCases = core.useCases();
    OrderUseCases orders = core.orders();
    OrderRepository repository = new OrderRepository();
    Database db = core.db();
    Routes routes = allRoutes.forModule("orders-api");

    routes.bind(OrdersApi.LIST, r -> {
      List<OrderSummaryView> all = new ArrayList<>();
      for (OrderQueries.Summary s : OrderQueries.summaries(db, r.context().client())) {
        if (r.query(OrdersApi.STATUS) == null || s.status() == r.query(OrdersApi.STATUS)) {
          all.add(new OrderSummaryView(s.id(), s.customer(), s.status(), s.version(), s.lineCount(), s.totalCents(), s.firstSku()));
        }
      }
      // summaries come sorted by id; the cursor is the last id of the previous page
      String after = r.query(OrdersApi.AFTER);
      List<OrderSummaryView> rest = all.stream().filter(s -> after == null || s.id().compareTo(after) > 0).toList();
      int limit = Math.max(1, Math.min(r.query(OrdersApi.LIMIT), 200));
      List<OrderSummaryView> page = rest.subList(0, Math.min(limit, rest.size()));
      String next = rest.size() > limit ? page.getLast().id() : null;
      return Outcome.ok(new Page<>(page, next));
    });

    routes.bind(OrdersApi.GET, r -> view(repository, db, r.context(), r.path(OrdersApi.ORDER_ID)));

    routes.bind(OrdersApi.PLACE, r -> {
      Context context = r.context();
      Outcome<OrderView> out =
          useCases
              .run(orders.placeOrder(), context, new PlaceOrder(r.body().customer()))
              .fold(placed -> view(repository, db, context, placed.orderId()), Outcome::failed);
      return out instanceof Outcome.Ok<OrderView> ok ? ok.header("Location", "/api/orders/" + ok.value().id()) : out;
    });

    routes.bind(OrdersApi.ADD_LINE, r -> {
      String id = r.path(OrdersApi.ORDER_ID);
      OrdersApi.AddLineBody b = r.body();
      return useCases
          .run(orders.addLine(), r.context(), new AddLine(id, b.sku(), b.quantity(), b.unitPriceCents()))
          .fold(added -> view(repository, db, r.context(), id), Outcome::failed);
    });

    routes.bind(OrdersApi.CANCEL, r -> {
      String id = r.path(OrdersApi.ORDER_ID);
      return useCases
          .run(orders.cancelOrder(), r.context(), new CancelOrder(id, r.body().reason()))
          .fold(cancelled -> view(repository, db, r.context(), id), Outcome::failed);
    });
  }

  private static Outcome<OrderView> view(OrderRepository repository, Database db, Context context, String id)
      throws SQLException {
    Optional<Order> order = repository.find(db, context.client(), new OrderId(id));
    return order.<Outcome<OrderView>>map(o -> Outcome.ok(OrderView.of(o)))
        .orElseGet(() -> Outcome.failed(UseCaseError.notFound("ORDER_NOT_FOUND", "There is no such order.")));
  }

  private static void bindOrdersAdmin(Routes routes, Database db) {
    routes
        .forModule("orders-admin")
        .bind(
            ADMIN_OVERVIEW,
            r -> {
              int open = 0;
              int cancelled = 0;
              long openTotal = 0;
              for (OrderQueries.Summary s : OrderQueries.summaries(db, r.context().client())) {
                if (s.status() == OrderStatus.OPEN) {
                  open++;
                  openTotal += s.totalCents();
                } else {
                  cancelled++;
                }
              }
              return Outcome.ok(new OrdersOverview(open, cancelled, openTotal));
            });
  }

  /**
   * Serves the application, or runs a command ({@code openapi}, {@code mcp-tools}).
   *
   * @param args the program arguments
   */
  public static void main(String[] args) {
    Declared declared = declareAll(AppOptions.builder().shutdownHook(true).build());
    switch (declared.app().launch(args, boot -> build(boot, declared, auth -> auth))) {
      case App.LaunchResult.Ran<?> ran -> System.exit(ran.exitCode());
      case App.LaunchResult.Started<?> started -> {}
    }
  }
}
