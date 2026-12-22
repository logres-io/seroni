package io.logres.seroni.config;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.JsonVectors;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * Runs {@code conformance/config/dotenv.json} (env-files contract, section 4): each case is a
 * file's text and its entries, or every failing line as a line number and a kind. The vector is
 * fixed by the contract; this test only compares.
 */
class DotenvVectorTest {

  @Test
  void dotenvVector() {
    JsonNode cases = JsonVectors.read("config/dotenv.json").get("cases");
    assertThat(cases.size()).isPositive();
    for (JsonNode c : cases) {
      String name = c.get("name").asString();
      Dotenv.Result result = Dotenv.parse(c.get("text").asString());
      if (c.has("errors")) {
        List<String> want = new ArrayList<>();
        for (JsonNode e : c.get("errors")) {
          want.add(e.get("line").asInt() + " " + e.get("kind").asString());
        }
        List<String> got = result.failures().stream().map(f -> f.line() + " " + f.kind()).toList();
        assertThat(got).as(name).isEqualTo(want);
      } else {
        List<String> want = new ArrayList<>();
        for (JsonNode e : c.get("entries")) {
          want.add(e.get("name").asString() + "=" + e.get("value").asString());
        }
        List<String> got = result.entries().stream().map(e -> e.name() + "=" + e.value()).toList();
        assertThat(result.failures()).as(name).isEmpty();
        assertThat(got).as(name).isEqualTo(want);
      }
    }
  }
}
