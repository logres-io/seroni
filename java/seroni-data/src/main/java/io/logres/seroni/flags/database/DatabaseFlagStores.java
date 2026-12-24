package io.logres.seroni.flags.database;

import io.logres.seroni.core.App;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.flags.FlagException;
import io.logres.seroni.flags.Flags;
import io.logres.seroni.usecase.OutboxWriter;
import java.sql.SQLException;

/** Factory for the PostgreSQL feature-flag driver ({@code database}). */
public final class DatabaseFlagStores {

  /** The migration set module id (kept as {@code "flags"} for migration history compatibility). */
  public static final String MIGRATION_ID = "flags";

  private DatabaseFlagStores() {}

  /** Declares the {@code flags} PostgreSQL migrations on an application for linear assembly. */
  public static void declare(App app) {
    ClassLoader loader = DatabaseFlagStores.class.getClassLoader();
    if (loader == null) {
      throw new IllegalStateException("DatabaseFlagStores has no class loader");
    }
    app.module("flags-database")
        .contribute(MigrationSet.class, new MigrationSet(MIGRATION_ID, loader, "db/migration/flags"));
  }

  /** Linear boot driver factory backed by the given {@link Database}. */
  public static Flags.BootDriverFactory driver(Database db) {
    return (boot, definitions) -> {
      db.requireTable("fw_feature_flags", "the database feature-flag store (call DatabaseFlagStores.declare(app))");
      // The application's use cases write their audit rows to the same table.
      OutboxWriter outbox = hasOutbox(db) ? new OutboxWriter(boot.ids(), boot.clock()) : null;
      DatabaseFlagStore store =
          new DatabaseFlagStore(db.pooledDataSource(), boot.clock(), outbox, boot.appName());
      if (!definitions.isEmpty()) {
        store.syncDefinitions(definitions);
      }
      return new Flags.Driver(store, store, "database");
    };
  }

  private static boolean hasOutbox(Database db) {
    try {
      return db.tableExists("outbox_messages");
    } catch (SQLException e) {
      throw FlagException.unavailable("flagsdb: look for the outbox failed", e);
    }
  }
}
