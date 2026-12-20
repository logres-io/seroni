package io.logres.seroni.locks.database;

import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.locks.LockStore;

/**
 * The {@code database} lock driver (locks contract section 5), chosen in code (config-and-code
 * contract, section 3.4). Call {@link #declare(App)} to contribute the {@code fw_lock} migration,
 * then {@link #store(Database, Boot)} during boot.
 */
public final class DatabaseLockStores {

  /** The module id; the migration history is keyed by it. */
  public static final String ID = "locks-database";

  private DatabaseLockStores() {}

  /** Declares the {@code fw_lock} migration on an application for linear assembly. */
  public static void declare(App app) {
    MigrationSet.contribute(app.module(ID), DatabaseLockStores.class, "db/migration/locks");
  }

  /** Creates a PostgreSQL-backed {@link LockStore} directly during linear boot. */
  public static LockStore store(Database database, Boot boot) {
    return build(database.name(), database, boot.monotonicClock());
  }

  private static LockStore build(String name, Database database, MonotonicClock clock) {
    database.requireTable(
        "fw_lock",
        "the database lock store '"
            + name
            + "' (call DatabaseLockStores.declare(app), which migrates it on the default instance)");
    return new LockStore(new DatabaseLockDriver(database.pooledDataSource()), clock);
  }
}
