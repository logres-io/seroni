package io.logres.seroni.ui;

import io.logres.seroni.ui.kit.Props;
import io.logres.seroni.ui.theme.ThemeValues;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * A client's override of the application's theme (contract server-rendered-ui.md section 18 rules 9
 * to 12): token values for the light and the dark mode, and the shell's logo. Its JSON is the form a
 * client setting holds:
 *
 * <pre>{@code
 * {"tokens": {"root": {"--primary": "#1d4ed8"}, "dark": {"--primary": "#60a5fa"}},
 *  "brand": {"name": "...", "logoUrl": "...", "logoSvg": "", "logoHeight": 28}}
 * }</pre>
 *
 * <p>The expected home is a client setting with {@link #problem()} as its rule, so a bad value is
 * refused when it is written: {@code ClientSetting.of("ui.theme", ClientTheme.class,
 * ClientTheme.NONE).rule(ClientTheme::problem)}.
 *
 * @param tokens the token values; null (absent in JSON) is none
 * @param brand the shell's logo, or null for none
 */
public record ClientTheme(ThemeValues tokens, Props.@Nullable Brand brand) {

  /** No override. */
  public static final ClientTheme NONE = new ClientTheme(ThemeValues.NONE, null);

  /** The longest brand name, in characters. */
  public static final int MAX_BRAND_NAME = 100;

  /** The longest logo URL. */
  public static final int MAX_LOGO_URL = 2048;

  /** The largest logo SVG, in bytes of UTF-8. */
  public static final int MAX_LOGO_SVG = 32 * 1024;

  /** The highest logo, in CSS pixels. */
  public static final int MAX_LOGO_HEIGHT = 128;

  /**
   * A theme; null tokens are none.
   *
   * @param tokens the token values
   * @param brand the shell's logo, or null for none
   */
  @SuppressWarnings("NullAway") // Jackson passes null for an absent "tokens"
  public ClientTheme {
    if (tokens == null) {
      tokens = ThemeValues.NONE;
    }
  }

  /**
   * Empty when the tokens pass {@link ThemeValues#problem()} and the brand its limits: a name of at
   * most 100 characters; a logo URL that is empty, a local path or an absolute http or https URL of
   * at most 2048 characters without white space or control characters; SVG markup of at most 32 KiB
   * that contains {@code <svg}; a logo height of 0 to 128. Otherwise what is wrong, without the
   * values. It has the shape of a client setting's rule ({@code ClientTheme::problem}).
   *
   * @return the problem, or empty
   */
  public Optional<String> problem() {
    Optional<String> p = tokens.problem();
    if (p.isPresent() || brand == null) {
      return p;
    }
    String name = brand.name();
    if (name != null && name.codePointCount(0, name.length()) > MAX_BRAND_NAME) {
      return Optional.of("the brand name has more than " + MAX_BRAND_NAME + " characters");
    }
    String url = brand.logoUrl();
    if (url != null && !url.isEmpty() && !brandUrl(url)) {
      return Optional.of("the brand logo URL must be a local path or an absolute http or https URL");
    }
    String svg = brand.logoSvg();
    if (svg != null
        && !svg.isEmpty()
        && (svg.getBytes(java.nio.charset.StandardCharsets.UTF_8).length > MAX_LOGO_SVG || !svg.contains("<svg"))) {
      return Optional.of("the brand logo SVG must contain <svg and have at most " + MAX_LOGO_SVG + " bytes");
    }
    if (brand.logoHeight() < 0 || brand.logoHeight() > MAX_LOGO_HEIGHT) {
      return Optional.of("the brand logo height must be 0 to " + MAX_LOGO_HEIGHT);
    }
    return Optional.empty();
  }

  private static boolean brandUrl(String s) {
    if (s.length() > MAX_LOGO_URL) {
      return false;
    }
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c <= 0x20 || c == 0x7f) {
        return false;
      }
    }
    if (s.startsWith("/") && !s.startsWith("//")) {
      return s.indexOf('\\') < 0;
    }
    try {
      URI u = new URI(s);
      String scheme = u.getScheme();
      return ("http".equals(scheme) || "https".equals(scheme)) && u.getHost() != null && u.getRawUserInfo() == null;
    } catch (URISyntaxException e) {
      return false;
    }
  }
}
