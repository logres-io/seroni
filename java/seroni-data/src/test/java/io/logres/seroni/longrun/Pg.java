package io.logres.seroni.longrun;

import io.logres.seroni.database.PostgresFixture;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * One PostgreSQL for every test class of the module, and a database of its own for every rig, as the
 * Go build's {@code fwtest.NewDatabase}: a rig that shares one names the other's.
 */
final class Pg {

  private static final AtomicInteger NEXT = new AtomicInteger();
  private static volatile PostgresFixture fixture;

  private Pg() {}

  static synchronized PostgresFixture fixture() {
    if (fixture == null) {
      fixture = PostgresFixture.start();
    }
    return fixture;
  }

  /** A new, empty database; its JDBC URL. */
  static String newDatabase() {
    PostgresFixture pg = fixture();
    String name = "longrun_" + NEXT.incrementAndGet();
    pg.createDatabase(name);
    return pg.jdbcUrl(name);
  }
}
