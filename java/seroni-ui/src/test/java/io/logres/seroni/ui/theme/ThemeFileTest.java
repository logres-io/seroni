package io.logres.seroni.ui.theme;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.conformance.Conformance;
import java.io.IOException;
import java.nio.file.Files;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/** The check of an application's theme file (contract section 18 rule 7). */
class ThemeFileTest {

  @Test
  void themeFileVectors() {
    JsonNode doc = ThemeValuesTest.JSON.readTree(Conformance.read("ui-theme/theme-files.json"));
    int n = 0;
    for (JsonNode c : doc.get("cases")) {
      Throwable failure = catchThrowable(() -> ThemeFile.check(c.get("css").asString()));
      assertThat(failure == null).as("%s: %s", c.get("name").asString(), failure).isEqualTo(c.get("ok").asBoolean());
      if (failure != null) {
        assertThat(failure).isInstanceOf(IllegalArgumentException.class);
      }
      n++;
    }
    assertThat(n).isGreaterThan(10);
  }

  @Test
  void theExampleThemePasses() throws IOException {
    ThemeFile.check(Files.readString(Conformance.root().getParent().resolve("ui-kit/theme/example-theme.css")));
  }

  @Test
  void anErrorNamesTheLineAndTheToken() {
    assertThatIllegalArgumentException()
        .isThrownBy(() -> ThemeFile.check(":root {\n  --radius-md: 6px;\n  --primray: #000;\n}\n"))
        .withMessageContaining("line 3")
        .withMessageContaining("--primray");
  }
}
