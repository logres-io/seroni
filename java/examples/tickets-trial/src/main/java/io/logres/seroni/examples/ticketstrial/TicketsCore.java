package io.logres.seroni.examples.ticketstrial;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.settings.ClientSettingsRepository;
import io.logres.seroni.settings.ClientSettingsStore;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.UseCases;

/** The write path of the ticket service without a web server: the capabilities the use cases need. */
public final class TicketsCore {

  /** The tickets module id; the migration history is keyed by it. */
  public static final String MODULE_ID = "tickets";

  /**
   * The core write-path services constructed during boot.
   *
   * @param databases the database registry
   * @param db the default database instance
   * @param useCases the use-case runner
   * @param events the event metadata factory
   * @param settings the per-client settings repository
   * @param tickets the ticket use cases
   */
  public record Services(
      Databases databases,
      Database db,
      UseCases useCases,
      Events events,
      ClientSettingsRepository settings,
      TicketUseCases tickets) {}

  private TicketsCore() {}

  /**
   * Declares the database, outbox, client-settings and tickets migrations on {@code app}.
   *
   * @param app the application being declared
   */
  public static void declare(App app) {
    Databases.declare(app);
    UseCases.declare(app);
    ClientSettingsStore.declare(app);
    MigrationSet.contribute(app.module(MODULE_ID), TicketsCore.class, "db/migration/tickets");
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
    ClientSettingsRepository settings = new ClientSettingsRepository();
    TicketUseCases tickets =
        new TicketUseCases(
            new TicketRepository(),
            settings,
            db,
            events,
            boot.ids(),
            boot.clock(),
            TicketUseCases.Policies.defaults());
    return new Services(databases, db, useCases, events, settings, tickets);
  }

  /**
   * Declares and starts the write-path application.
   *
   * @param options the application options
   * @return the running application
   */
  public static Running<Services> start(AppOptions options) {
    App app = App.create("tickets-trial", options);
    declare(app);
    return app.start(TicketsCore::build);
  }
}
