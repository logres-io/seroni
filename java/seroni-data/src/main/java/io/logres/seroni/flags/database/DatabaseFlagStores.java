package io.logres.seroni.flags.database;

import io.logres.seroni.core.App;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.flags.Flags;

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
      DatabaseFlagStore store = new DatabaseFlagStore(db.pooledDataSource(), boot.clock());
      if (!definitions.isEmpty()) {
        store.syncDefinitions(definitions);
      }
      return new Flags.Driver(store, store, "database");
    };
  }
}
