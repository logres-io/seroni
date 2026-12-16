package io.logres.seroni.examples.ordersdemo;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.database.sql.SqlSchemaCheck;
import java.nio.file.Path;
import java.sql.Connection;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

/**
 * Verifies every SQL statement in {@link OrderSql} against a migrated embedded PostgreSQL 18 schema
 * using server-side {@code PREPARE}/describe without executing any statement.
 */
class OrderSqlSchemaCheckTest {

  static PostgresFixture pg;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @Test
  void everyOrderSqlStatementPreparesCleanlyAgainstMigratedPostgres18() throws Exception {
    pg.reset();
    try (Running<OrdersDemo.Services> running =
        OrdersDemo.start(
            AppOptions.builder()
                .configDirectory(Path.of("config"))
                .environment(pg.env())
                .build())) {
      assertThat(OrderSqlImpl.QUERIES).hasSize(8);
      try (Connection conn = running.services().db().dataSource().getConnection()) {
        SqlSchemaCheck.verify(conn, OrderSqlImpl.QUERIES);
      }
      SqlSchemaCheck.verify(running.services().db().dataSource(), OrderSqlImpl.QUERIES);
    }
  }
}
