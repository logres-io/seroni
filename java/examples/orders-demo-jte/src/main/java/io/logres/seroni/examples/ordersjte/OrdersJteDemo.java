package io.logres.seroni.examples.ordersjte;

import gg.jte.Content;
import io.logres.seroni.admin.Admin;
import io.logres.seroni.admin.AdminRegistry;
import io.logres.seroni.admin.AdminSection;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.ui.UiAssets;
import io.logres.seroni.ui.Views;
import io.logres.seroni.ui.admin.AdminPages;
import io.logres.seroni.ui.kit.Markup;
import io.logres.seroni.ui.kit.Props;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Set;

/**
 * The orders pages as a server-rendered application: seroni-ui's assets, the orders UI, and the
 * admin pages behind the HTTP server. Run it with {@code HTTP_PORT=<free port>}; it needs no
 * database and no configuration file.
 */
public final class OrdersJteDemo {

  /** The demo's application code: its admin permissions are {@code orders:admin:{section}:{action}}. */
  public static final ApplicationCode APPLICATION = new ApplicationCode("orders");

  static final AdminSection ORDERS_ADMIN_SECTION =
      AdminSection.of(
              "orders", "Orders", AdminSection.PATH_PREFIX + "/orders", APPLICATION.value() + ":admin:orders:view")
          .icon("i-lucide-list")
          .description("How many orders the demo holds, by status.");

  private OrdersJteDemo() {}

  /** Services exposed by the running JTE demo. */
  public record Services(Http.Server http, OrderStore store) {}

  static Props.AppShell shell() {
    return new Props.AppShell(
        "/orders",
        List.of(
            new Props.NavGroup(
                null,
                List.of(
                    new Props.NavItem("Orders", "/orders", "list", true),
                    new Props.NavItem("Admin", "/admin", "settings", false)))),
        new Props.ShellUser("Demo user", "demo@example.com", "D"),
        "demo",
        "/orders",
        null,
        "/orders",
        null,
        null);
  }

  static Views views(UiAssets assets) {
    return Views.builder(assets).titleSuffix(" - Orders demo").shell(r -> shell()).build();
  }

  static Context demoAdministrator() {
    return Context.of(new ClientId("demo"))
        .withPrincipal(new PrincipalId("usr_demo"))
        .withPermissions(Set.of(APPLICATION.value() + ":admin:*:*"));
  }

  /** Declares and starts the server-rendered demo. */
  public static Running<Services> start(AppOptions options) {
    UiAssets assets = UiAssets.load();
    App app = App.create("orders-demo-jte", options);
    Http.declare(app);
    Admin.Declared admin = Admin.declare(app, APPLICATION).config().section(ORDERS_ADMIN_SECTION);

    return app.start(
        b -> {
          String env = b.config().environment();
          if (!List.of("local", "test").contains(env)) {
            throw new IllegalStateException(
                "the orders demo signs every request in as an administrator; it runs only with APP_ENV local or test, not "
                    + env);
          }
          Http.Server http = Http.build(b);
          http.contextResolver(request -> demoAdministrator());
          Routes routes = http.routes();

          assets.register(routes.forModule("ui"));
          OrderStore store = OrderStore.seeded(Instant.now());
          Views views = views(assets);
          new OrdersUi(views, store, InstantSource.system()).register(routes.forModule("orders-ui"));

          AdminRegistry registry = admin.mount(b, routes);
          AdminPages pages = AdminPages.builder(views, registry).backTo("/orders").build();
          Routes adminRoutes = routes.forModule("orders-admin");
          pages.routes(adminRoutes);
          adminRoutes.get(
              ORDERS_ADMIN_SECTION.path(),
              r -> pages.page(r, ORDERS_ADMIN_SECTION.id(), "Orders", counts(store)),
              RouteOptions.requiresContext());
          return new Services(http, store);
        });
  }

  private static Content counts(OrderStore store) {
    return out -> {
      out.writeContent("<ul id=\"orders-admin-counts\" class=\"flex flex-col gap-1 text-sm\">");
      for (String status : Order.STATUSES) {
        int n = store.list(null, status, "created", true, 1, 1).total();
        out.writeContent("<li><span class=\"font-medium\">");
        Markup.text(status).writeTo(out);
        out.writeContent("</span>: " + n + "</li>");
      }
      out.writeContent("</ul>");
    };
  }

  /** Serves the pages or runs a CLI command. */
  public static void main(String[] args) {
    UiAssets assets = UiAssets.load();
    App app = App.create("orders-demo-jte", AppOptions.builder().shutdownHook(true).build());
    Http.declare(app);
    Admin.Declared admin = Admin.declare(app, APPLICATION).config().section(ORDERS_ADMIN_SECTION);
    switch (app.launch(
        args,
        b -> {
          String env = b.config().environment();
          if (!List.of("local", "test").contains(env)) {
            throw new IllegalStateException(
                "the orders demo signs every request in as an administrator; it runs only with APP_ENV local or test, not "
                    + env);
          }
          Http.Server http = Http.build(b);
          http.contextResolver(request -> demoAdministrator());
          Routes routes = http.routes();
          assets.register(routes.forModule("ui"));
          OrderStore store = OrderStore.seeded(Instant.now());
          Views views = views(assets);
          new OrdersUi(views, store, InstantSource.system()).register(routes.forModule("orders-ui"));
          AdminRegistry registry = admin.mount(b, routes);
          AdminPages pages = AdminPages.builder(views, registry).backTo("/orders").build();
          Routes adminRoutes = routes.forModule("orders-admin");
          pages.routes(adminRoutes);
          adminRoutes.get(
              ORDERS_ADMIN_SECTION.path(),
              r -> pages.page(r, ORDERS_ADMIN_SECTION.id(), "Orders", counts(store)),
              RouteOptions.requiresContext());
          return new Services(http, store);
        })) {
      case App.LaunchResult.Ran<?> ran -> System.exit(ran.exitCode());
      case App.LaunchResult.Started<?> started -> {}
    }
  }
}
