package io.logres.seroni.database;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

final class SqlScrubberCanaryTest {

  @Test
  void scrubStripsPlantedCanaries() throws Exception {
    Path file = Path.of("..", "..", "conformance", "trace", "canaries.json");
    Map<String, Object> doc =
        new ObjectMapper().readValue(Files.readString(file), new TypeReference<>() {});
    @SuppressWarnings("unchecked")
    Map<String, String> canaries = (Map<String, String>) doc.get("canaries");

    String sql =
        "-- name: FindCustomer :one\n"
            + "SELECT id FROM customers WHERE email = '"
            + canaries.get("sqlStringLiteral")
            + "' AND note = $tag$"
            + canaries.get("sqlDollarLiteral")
            + "$tag$ AND seq = "
            + canaries.get("sqlNumberLiteral")
            + " AND id = $1";
    String scrubbed = SqlScrubber.scrub(sql);
    assertTrue(scrubbed.contains("-- name: FindCustomer :one"));
    assertTrue(scrubbed.contains("$1"));
    for (String key : List.of("sqlStringLiteral", "sqlDollarLiteral", "sqlNumberLiteral")) {
      assertFalse(
          scrubbed.contains(canaries.get(key)),
          () -> "canary " + key + " leaked into scrubbed SQL: " + scrubbed);
    }
  }
}
