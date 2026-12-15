package io.logres.seroni.ui.theme;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;

import io.logres.seroni.conformance.Conformance;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** The value grammar of a client's override, the token list against tokens.css, and the stylesheet. */
class ThemeValuesTest {

  static final JsonMapper JSON = JsonMapper.builder().build();

  @Test
  void valueVectors() {
    JsonNode doc = JSON.readTree(Conformance.read("ui-theme/values.json"));
    int n = 0;
    for (JsonNode c : doc.get("cases")) {
      String token = c.get("token").asString();
      String value = c.get("value").asString();
      Optional<String> p = ThemeValues.checkValue(token, value);
      assertThat(p.isEmpty()).as("%s %s: %s", token, value, p).isEqualTo(c.get("ok").asBoolean());
      if (p.isPresent() && !value.isEmpty()) {
        assertThat(p.get()).as("the problem repeats the value").doesNotContain(value);
      }
      n++;
    }
    assertThat(n).isGreaterThan(50);
  }

  @Test
  void theStylesheetIsSortedAndOmitsAnEmptyRule() {
    ThemeValues v =
        new ThemeValues(Map.of("--ring", "#000", "--background", "#fff"), Map.of("--ring", "#fff", "--background", "#000"));
    assertThat(v.css()).isEqualTo(":root{--background:#fff;--ring:#000}\n.dark{--background:#000;--ring:#fff}\n");
    assertThat(new ThemeValues(Map.of("--radius-md", "4px"), null).css()).isEqualTo(":root{--radius-md:4px}\n");
    assertThat(ThemeValues.NONE.css()).isEmpty();
  }

  @Test
  void theStylesheetOfARefusedOverrideIsNeverMade() {
    assertThatIllegalStateException().isThrownBy(() -> new ThemeValues(Map.of("--primary", "red;}"), Map.of()).css());
  }

  private static List<String> declared(String css, String header) {
    int i = css.indexOf(header);
    assertThat(i).as("tokens.css has a %s block", header).isGreaterThanOrEqualTo(0);
    int end = css.indexOf("\n}", i);
    assertThat(end).isGreaterThan(i);
    List<String> out = new ArrayList<>();
    Matcher m = Pattern.compile("(?m)^\\s*(--[a-z0-9-]+)\\s*:").matcher(css.substring(i, end));
    while (m.find()) {
      out.add(m.group(1));
    }
    return out;
  }

  /** The list and the defaults agree (rule 1): tokens.css declares every listed token, the mode ones in .dark too. */
  @Test
  void tokensCssDeclaresExactlyTheList() throws IOException {
    Path file = Conformance.root().getParent().resolve("ui-kit/theme/tokens.css");
    String css = Files.readString(file);
    List<String> themed = declared(css, "\n@theme {");
    List<String> root = declared(css, "\n:root {");
    List<String> dark = declared(css, "\n.dark {");
    List<String> all = new ArrayList<>(themed);
    all.addAll(root);
    all.addAll(dark);
    for (String name : all) {
      assertThat(ThemeTokens.lookup(name)).as("tokens.json lists %s", name).isPresent();
    }
    for (ThemeToken t : ThemeTokens.all()) {
      assertThat(themed.contains(t.name()) || root.contains(t.name())).as("tokens.css declares %s", t.name()).isTrue();
      assertThat(dark.contains(t.name())).as("%s in .dark", t.name()).isEqualTo(t.kind().mode());
    }
    assertThat(ThemeTokens.all()).hasSizeGreaterThan(100);
  }
}
