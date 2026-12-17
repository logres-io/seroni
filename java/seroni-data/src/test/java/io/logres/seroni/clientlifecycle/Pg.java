package io.logres.seroni.clientlifecycle;

import io.logres.seroni.database.PostgresFixture;
import java.util.concurrent.atomic.AtomicInteger;

/** One PostgreSQL container for the module's tests, a database per test. */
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

  static String newDatabase() {
    PostgresFixture pg = fixture();
    String name = "clientlifecycle_" + NEXT.incrementAndGet();
    pg.createDatabase(name);
    return pg.jdbcUrl(name);
  }
}
