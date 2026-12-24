package io.logres.seroni.ui;

import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;

/**
 * The {@code Content-Security-Policy} of a server-rendered page.
 *
 * <p>It is the strict policy of {@code Csp.strict} (static-assets contract section 7) with two
 * differences that Datastar and the kit force, and nothing else relaxed:
 *
 * <ul>
 *   <li>{@code script-src} adds {@code 'unsafe-eval'}: Datastar compiles every {@code data-*}
 *       expression with the {@code Function} constructor (its 1.0.5 bundle does; there is no
 *       CSP-safe build). The scripts that run are still only the module's own {@code datastar.js}
 *       ({@code 'self'}) and the hashes an application lists; there is no inline script, so no
 *       nonce is needed, and an injected {@code <script>} is still refused.
 *   <li>{@code style-src-attr 'unsafe-inline'}: the kit's markup carries a few {@code style="..."}
 *       attributes (a hidden panel before Datastar runs, the select's check-mark custom property,
 *       the sidebar logo size). {@code <style>} elements and external styles stay limited to {@code
 *       'self'}, except in a document that loads the code editor or the diagram script, which write
 *       a {@code <style>} themselves.
 * </ul>
 *
 * <p>Because of the first difference this policy is weaker against an XSS that can write attribute
 * values than the Nuxt UI package's strict policy, which has no {@code 'unsafe-eval'}. The module
 * escapes every dynamic value (see {@code Markup}) so that such a hole is not expected to exist;
 * the policy is the second line, not the first. That trade-off is the main reason to prefer the Nuxt
 * UI package for an application that handles untrusted content.
 *
 * <p>An application may name extra image hosts, for example a map's tile server (contract
 * server-rendered-ui.md section 6 rule 1, amended 2026-11-12): they follow {@code img-src 'self'
 * data:} and nothing else in the policy changes. Extra connect sources (amended 2026-12-18), the
 * hosts a script of the page may send requests to, for example the platform's push gateway, follow
 * {@code connect-src 'self'} by the same rule.
 */
public final class ViewCsp {

  private ViewCsp() {}

  private static final Pattern HASH = Pattern.compile("sha(256|384|512)-[A-Za-z0-9+/]+={0,2}");

  /**
   * An extra image or connect source, matched after ASCII upper case is lowered: an https origin, one
   * optional leading wildcard label, host labels of letters, digits and hyphens, an optional port,
   * nothing after.
   */
  private static final Pattern SOURCE =
      Pattern.compile("https://(\\*\\.)?[a-z0-9-]+(\\.[a-z0-9-]+)*(:[1-9][0-9]{0,4})?");

  /**
   * The one other form a connect source may take, and only when the application says it runs in
   * local or test: plain {@code http} on the host {@code localhost} or {@code 127.0.0.1}, with an
   * optional port. There is no {@code [::1]}: a policy cannot name an IPv6 address (a browser
   * ignores such a source), so a platform that listens there is named as {@code localhost}.
   */
  private static final Pattern LOOPBACK_HTTP_SOURCE =
      Pattern.compile("http://(localhost|127\\.0\\.0\\.1)(:[1-9][0-9]{0,4})?");

  /**
   * The policy.
   *
   * @param scriptHashes hashes of the application's own inline scripts ({@code sha256-...}, no
   *     quotes); normally none
   * @return the header value
   * @throws IllegalArgumentException when a hash is malformed
   */
  public static String policy(String... scriptHashes) {
    return policy(List.of(scriptHashes), List.of(), List.of());
  }

  /**
   * The policy with extra image sources after {@code img-src 'self' data:}. Each source is an
   * {@code https} origin, {@code https://host} or {@code https://host:port}, optionally with one
   * leading wildcard label ({@code https://*.example.org}): host labels of letters, digits and
   * hyphens, a port of 1 to 65535, nothing after the authority (no path, query or fragment, not
   * even a trailing slash), no user-info. ASCII upper case is lowered; duplicates collapse to the
   * first; the given order is kept. With no image sources the policy is exactly {@link
   * #policy(String...)}'s.
   *
   * @param scriptHashes hashes of the application's own inline scripts ({@code sha256-...}, no
   *     quotes); normally none
   * @param imageSources extra image hosts, for example {@code https://tile.openstreetmap.org};
   *     normally none
   * @return the header value
   * @throws IllegalArgumentException when a hash or an image source is malformed (a bare {@code
   *     *}, a bare scheme, {@code data:}, {@code blob:}, {@code http}, whitespace, quotes, commas,
   *     semicolons, a path ...)
   */
  public static String policy(List<String> scriptHashes, List<String> imageSources) {
    return policy(scriptHashes, imageSources, List.of());
  }

  /**
   * The policy with extra image sources after {@code img-src 'self' data:} and extra connect
   * sources after {@code connect-src 'self'} (contract section 6 rule 1, amended 2026-12-18): the
   * origins a script of the page may send requests to, for example the platform's push gateway,
   * which the {@code <fc-push>} element listens at. A connect source follows the rule of an image
   * source, to the letter. With no connect sources the policy is exactly {@link #policy(List,
   * List)}'s, byte for byte.
   *
   * @param scriptHashes hashes of the application's own inline scripts; normally none
   * @param imageSources extra image hosts; normally none
   * @param connectSources extra connect hosts, for example {@code https://platform.example.com};
   *     normally none
   * @return the header value
   * @throws IllegalArgumentException when a hash, an image source or a connect source is malformed
   */
  public static String policy(List<String> scriptHashes, List<String> imageSources, List<String> connectSources) {
    return policy(scriptHashes, imageSources, connectSources, false);
  }

  /**
   * {@link #policy(List, List, List)} where, when {@code loopbackHttp} is true, a connect source
   * may also be a plain-{@code http} origin on the host {@code localhost} or {@code 127.0.0.1}
   * with an optional port ({@code http://localhost:8080}), for a platform on a developer's own
   * machine (contract section 21 rule 5). Every other plain-{@code http} source is still an error,
   * and so is {@code http://[::1]}: a policy cannot name an IPv6 address. Pass true only for an
   * application running in local or test; nothing here reads the environment. An image source is
   * never plain {@code http}.
   *
   * @param scriptHashes hashes of the application's own inline scripts; normally none
   * @param imageSources extra image hosts; normally none
   * @param connectSources extra connect hosts; normally none
   * @param loopbackHttp whether a plain-{@code http} loopback connect source is accepted
   * @return the header value
   * @throws IllegalArgumentException when a hash or a source is malformed
   */
  public static String policy(
      List<String> scriptHashes, List<String> imageSources, List<String> connectSources, boolean loopbackHttp) {
    StringBuilder script = new StringBuilder("script-src 'self' 'unsafe-eval'");
    for (String hash : scriptHashes) {
      if (!HASH.matcher(hash).matches()) {
        throw new IllegalArgumentException(
            "a script hash must be sha256-, sha384- or sha512- followed by base64, without quotes");
      }
      script.append(" '").append(hash).append('\'');
    }
    String img = sourceList("img-src 'self' data:", "image", imageSources, false);
    String connect = sourceList("connect-src 'self'", "connect", connectSources, loopbackHttp);
    return "default-src 'self'; "
        + script
        + "; style-src 'self'; style-src-attr 'unsafe-inline'; "
        + img
        + "; font-src 'self'; "
        + connect
        + "; frame-ancestors 'none'; base-uri 'none'; form-action 'self';"
        + " object-src 'none'";
  }

  /**
   * The island scripts that write a {@code <style>} element: CodeMirror for its layout and Mermaid
   * into its drawing. Without it the editor has no form and a diagram is black shapes.
   */
  static final List<String> STYLE_SCRIPTS = List.of("fc-code-editor.js", "fc-diagram.js");

  /**
   * The policy of a document that loads one of {@link #STYLE_SCRIPTS} (contract section 6 rule 1,
   * amended 2026-12-24): {@code style-src} also takes {@code 'unsafe-inline'}, and nothing else
   * changes.
   */
  static String withInlineStyles(String policy) {
    return policy.replace("; style-src 'self';", "; style-src 'self' 'unsafe-inline';");
  }

  /** A directive followed by its extra sources: each checked and lower-cased, once, in the order given. */
  private static String sourceList(String directive, String kind, List<String> sources, boolean loopbackHttp) {
    StringBuilder out = new StringBuilder(directive);
    List<String> seen = new ArrayList<>();
    for (String source : sources) {
      String src = extraSource(kind, source, loopbackHttp);
      if (!seen.contains(src)) {
        seen.add(src);
        out.append(' ').append(src);
      }
    }
    return out.toString();
  }

  /**
   * One extra image or connect source, checked and lower-cased. Only ASCII letters are lowered
   * ({@code toLowerCase} would turn the Kelvin sign into {@code k}); anything else outside the
   * rule's characters fails the pattern.
   */
  private static String extraSource(String kind, String source, boolean loopbackHttp) {
    boolean ok = source != null;
    String src = "";
    if (ok) {
      StringBuilder lower = new StringBuilder(source.length());
      for (int i = 0; i < source.length(); i++) {
        char c = source.charAt(i);
        lower.append(c >= 'A' && c <= 'Z' ? (char) (c + ('a' - 'A')) : c);
      }
      src = lower.toString();
      ok = SOURCE.matcher(src).matches() || (loopbackHttp && LOOPBACK_HTTP_SOURCE.matcher(src).matches());
      int colon = src.lastIndexOf(':');
      if (ok && colon > src.indexOf("://") + 3 && !src.endsWith("]")) {
        ok = Integer.parseInt(src.substring(colon + 1)) <= 65535;
      }
    }
    if (!ok && kind.equals("connect") && LOOPBACK_HTTP_SOURCE.matcher(src).matches()) {
      throw new IllegalArgumentException(
          "connect source \""
              + source
              + "\" is plain http on a loopback host, which the policy takes only for an application running"
              + " in local or test (Views.Builder#loopbackConnectSources)");
    }
    if (!ok) {
      throw new IllegalArgumentException(
          kind
              + " source "
              + (source == null ? "null" : '"' + source + '"')
              + " must be an https origin, https://host or https://host:port, optionally with one"
              + " leading wildcard label (https://*.example.org), with nothing after the host or"
              + " port");
    }
    return src;
  }
}
