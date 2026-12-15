package io.logres.seroni.examples.ordersdemo;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.examples.ordersdemo.Commands.AddLine;
import io.logres.seroni.examples.ordersdemo.Commands.CancelOrder;
import io.logres.seroni.examples.ordersdemo.Commands.PlaceOrder;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;

/**
 * Starts the application, places an order, adds two lines and cancels it, then lists the
 * client's orders. Run it with a PostgreSQL reachable at the address in
 * {@code config/application.yaml}.
 */
public final class OrdersDemo {

  /** The orders module id; the migration history is keyed by it. */
  public static final String MODULE_ID = "orders";

  /**
   * The core write-path services constructed during boot.
   *
   * @param databases the database registry
   * @param db the default database instance
   * @param useCases the use-case runner
   * @param events the event metadata factory
   * @param orders the order use cases
   */
  public record Services(
      Databases databases,
      Database db,
      UseCases useCases,
      Events events,
      OrderUseCases orders) {}

  private OrdersDemo() {}

  /**
   * Declares the database, outbox and orders migrations on {@code app}.
   *
   * @param app the application being declared
   */
  public static void declare(App app) {
    Databases.declare(app);
    UseCases.declare(app);
    MigrationSet.contribute(app.module(MODULE_ID), OrdersDemo.class, "db/migration/orders");
  }

  /**
   * Builds the core write-path services.
   *
   * @param boot the boot context
   * @return the built services
   */
  public static Services build(Boot boot) {
    Databases databases = Databases.build(boot);
    Database db = databases.defaultInstance();
    UseCases useCases = UseCases.build(boot, db);
    Events events = Events.create(boot);
    OrderUseCases orders =
        new OrderUseCases(
            new OrderRepository(), db, events, boot.ids(), OrderUseCases.Policies.defaults());
    return new Services(databases, db, useCases, events, orders);
  }

  /**
   * Declares and starts the write-path application.
   *
   * @param options the application options
   * @return the running application
   */
  public static Running<Services> start(AppOptions options) {
    App app = App.create("orders-demo", options);
    declare(app);
    return app.start(OrdersDemo::build);
  }

  /**
   * Runs the scenario for one client.
   *
   * @param services the running core services
   * @param client the client the orders belong to
   * @return one line per step, then the order list
   * @throws SQLException when listing the orders fails
   */
  public static List<String> run(Services services, ClientId client) throws SQLException {
    UseCases useCases = services.useCases();
    OrderUseCases orders = services.orders();
    Context context = Context.of(client).withPrincipal(new PrincipalId("usr_demo"));
    List<String> report = new ArrayList<>();

    UseCaseResult<OrderEvents.OrderPlaced> placed =
        useCases.run(orders.placeOrder(), context, new PlaceOrder("Ada Lovelace"));
    report.add("place: " + describe(placed));
    if (!(placed instanceof UseCaseResult.Committed<OrderEvents.OrderPlaced> c)) {
      return report;
    }
    String orderId = c.event().orderId();
    report.add(
        "add: "
            + describe(useCases.run(orders.addLine(), context, new AddLine(orderId, "ANALYTICAL-ENGINE", 1, 120_000))));
    report.add(
        "add: "
            + describe(useCases.run(orders.addLine(), context, new AddLine(orderId, "PUNCH-CARDS", 500, 3))));
    report.add(
        "cancel: "
            + describe(useCases.run(orders.cancelOrder(), context, new CancelOrder(orderId, "changed my mind"))));
    report.add(
        "add after cancel: "
            + describe(useCases.run(orders.addLine(), context, new AddLine(orderId, "PUNCH-CARDS", 1, 3))));
    for (OrderQueries.Summary s : OrderQueries.summaries(services.db(), client)) {
      report.add(
          "order %s %s v%d: %d lines, %d cents"
              .formatted(s.id(), s.status(), s.version(), s.lineCount(), s.totalCents()));
    }
    return report;
  }

  private static String describe(UseCaseResult<?> result) {
    return switch (result) {
      case UseCaseResult.Committed<?> ok -> "committed " + ok.event().metadata().type();
      case UseCaseResult.Unchanged<?> same -> "unchanged";
      case UseCaseResult.Failed<?> failed ->
          failed.error().kind() + " " + failed.error().code();
    };
  }

  /**
   * Starts, runs once for the client {@code demo} and shuts down.
   *
   * @param args ignored
   * @throws SQLException when listing the orders fails
   */
  public static void main(String[] args) throws SQLException {
    try (Running<Services> running = start(AppOptions.builder().shutdownHook(true).build())) {
      run(running.services(), new ClientId("demo")).forEach(System.out::println);
    }
  }
}
