package io.logres.seroni.database;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

class SqlScrubberTest {

  @Test
  void scrubsLiteralsWhilePreservingPlaceholdersIdentifiersAndComments() {
    String sql =
        "-- name: find_order\n"
            + "SELECT \"order_1\", status FROM orders "
            + "WHERE client_id = $1 AND email = 'ada@example.com' AND note = $$secret$$ "
            + "AND total > 42.50 AND flags = 0xFF AND kind = E'a\\'b' LIMIT 25";
    String scrubbed = SqlScrubber.scrub(sql);
    assertThat(scrubbed)
        .isEqualTo(
            "-- name: find_order\n"
                + "SELECT \"order_1\", status FROM orders "
                + "WHERE client_id = $1 AND email = ? AND note = ? "
                + "AND total > ? AND flags = ? AND kind = ? LIMIT ?");
  }
}
