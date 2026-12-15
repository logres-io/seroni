package io.logres.seroni.ui.theme;

import java.io.IOException;
import java.io.InputStream;
import java.io.UncheckedIOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The list of design tokens: {@code ui-kit/theme/tokens.json}, a resource of this module ({@code
 * fw-ui/theme/tokens.json}), read once (contract server-rendered-ui.md section 18 rule 1).
 */
public final class ThemeTokens {

  private static final List<ThemeToken> LIST = load();
  private static final Map<String, ThemeToken> BY_NAME = index(LIST);

  private ThemeTokens() {}

  /**
   * The tokens, in the order of the documentation.
   *
   * @return the list
   */
  public static List<ThemeToken> all() {
    return LIST;
  }

  /**
   * The token with the name.
   *
   * @param name the name, with its {@code --}
   * @return the token, or empty when the name is not listed
   */
  public static Optional<ThemeToken> lookup(String name) {
    return Optional.ofNullable(BY_NAME.get(name));
  }

  private static List<ThemeToken> load() {
    try (InputStream in = ThemeTokens.class.getResourceAsStream("/fw-ui/theme/tokens.json")) {
      if (in == null) {
        throw new IllegalStateException("seroni-ui resource missing from the jar: fw-ui/theme/tokens.json");
      }
      JsonNode doc = JsonMapper.builder().build().readTree(in);
      List<ThemeToken> out = new ArrayList<>();
      for (JsonNode t : doc.get("tokens")) {
        out.add(
            new ThemeToken(
                t.get("name").asString(),
                ThemeToken.Kind.valueOf(t.get("kind").asString().toUpperCase(Locale.ROOT)),
                t.get("group").asString()));
      }
      return List.copyOf(out);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  private static Map<String, ThemeToken> index(List<ThemeToken> list) {
    Map<String, ThemeToken> m = new LinkedHashMap<>();
    for (ThemeToken t : list) {
      m.put(t.name(), t);
    }
    return Map.copyOf(m);
  }
}
