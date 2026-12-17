package io.logres.seroni.ui;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.Conformance;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** A client's override as JSON (contract section 18 rules 9 to 11): accepted or not, and its exact stylesheet. */
class ClientThemeTest {

  /** As the client settings read a value: unknown properties ignored. */
  private static final JsonMapper JSON =
      JsonMapper.builder().disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES).build();

  @Test
  void clientThemeVectors() {
    JsonNode doc = JSON.readTree(Conformance.read("ui-theme/client-themes.json"));
    int n = 0;
    for (JsonNode c : doc.get("cases")) {
      String name = c.get("name").asString();
      ClientTheme theme = JSON.treeToValue(c.get("theme"), ClientTheme.class);
      Optional<String> problem = theme.problem();
      assertThat(problem.isEmpty()).as("%s: %s", name, problem).isEqualTo(c.get("ok").asBoolean());
      if (problem.isEmpty()) {
        String css = theme.tokens().isEmpty() ? "" : theme.tokens().css();
        assertThat(css).as(name).isEqualTo(c.get("css").asString());
      }
      n++;
    }
    assertThat(n).isGreaterThan(10);
  }

  @Test
  void noneHasNoProblemAndNoTokens() {
    assertThat(ClientTheme.NONE.problem()).isEmpty();
    assertThat(ClientTheme.NONE.tokens().isEmpty()).isTrue();
    assertThat(JSON.readValue("{}", ClientTheme.class)).isEqualTo(ClientTheme.NONE);
  }
}
