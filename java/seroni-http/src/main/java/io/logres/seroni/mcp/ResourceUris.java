package io.logres.seroni.mcp;

import java.net.InetAddress;
import java.util.Locale;
import org.jspecify.annotations.Nullable;

/**
 * The canonical form of a resource URI (MCP contract section 4.4; the platform's MCP authorization
 * specification, section 2.2): the string the platform stores, compares and puts in a resource
 * token's {@code aud}. The scheme and the host are lower-cased, the default port ({@code :443} for
 * {@code https}, {@code :80} for {@code http}) and a path that is exactly {@code /} are dropped, and
 * the rest of the path is kept as given: resources are compared as strings.
 *
 * <p>A URI is acceptable when it is {@code https} (or {@code http} on {@code localhost}, {@code
 * 127.0.0.0/8} or {@code [::1]}) with a host, no user information, no query, no fragment, and at most
 * {@value #MAX_LENGTH} characters in canonical form. The framework accepts a subset of what the
 * platform accepts, so that its implementations agree without a URI parser: printable ASCII only, a
 * host of letters, digits, {@code -}, {@code .} and {@code _} or a bracketed IPv6 address, a port of
 * digits, and a path of RFC 3986 path characters with well-formed percent-escapes. For every URI it
 * accepts, the result is the platform's ({@code conformance/mcp/resource-uris.json}); Go's {@code
 * mcp.CanonicalResource} is the same function.
 */
public final class ResourceUris {

  /** The longest canonical resource URI the platform stores. */
  public static final int MAX_LENGTH = 500;

  private static final String PATH_CHARACTERS = "-._~!$&'()*+,;=:@/";

  private ResourceUris() {}

  /** The canonical form of a URI, or why it is not acceptable as a resource. */
  public sealed interface Canonical permits Accepted, Refused {}

  /**
   * The URI is acceptable.
   *
   * @param uri its canonical form
   */
  public record Accepted(String uri) implements Canonical {}

  /**
   * The URI is not acceptable as a resource.
   *
   * @param reason why, to follow "the URI" in a sentence ("has a query")
   */
  public record Refused(String reason) implements Canonical {}

  /** A host and port split from an authority, or the reason they cannot be. */
  private record Authority(String host, String port, boolean ipv6, String problem) {
    static Authority refused(String problem) {
      return new Authority("", "", false, problem);
    }
  }

  /**
   * The canonical form of a resource URI.
   *
   * @param raw the URI as configured
   * @return the canonical form, or the reason it is refused
   */
  public static Canonical canonical(String raw) {
    if (raw.isEmpty()) {
      return new Refused("is empty");
    }
    if (raw.length() > 2 * MAX_LENGTH) {
      return new Refused("is too long");
    }
    for (int i = 0; i < raw.length(); i++) {
      char c = raw.charAt(i);
      if (c <= 0x20 || c >= 0x7f || c == '\\') {
        return new Refused("contains a space, a control character, a backslash or a character outside ASCII");
      }
    }
    if (raw.indexOf('#') >= 0) {
      return new Refused("has a fragment");
    }
    if (raw.indexOf('?') >= 0) {
      return new Refused("has a query");
    }
    int sep = raw.indexOf("://");
    if (sep <= 0 || !raw.substring(0, sep).chars().allMatch(c -> isLetter((char) c))) {
      return new Refused("is not an absolute URI with a host");
    }
    String scheme = raw.substring(0, sep).toLowerCase(Locale.ROOT);
    String rest = raw.substring(sep + 3);
    int slash = rest.indexOf('/');
    String authority = slash < 0 ? rest : rest.substring(0, slash);
    String path = slash < 0 ? "" : rest.substring(slash);
    if (authority.indexOf('@') >= 0) {
      return new Refused("has user information");
    }
    Authority a = split(authority);
    if (!a.problem().isEmpty()) {
      return new Refused(a.problem());
    }
    String pathProblem = checkPath(path);
    if (!pathProblem.isEmpty()) {
      return new Refused(pathProblem);
    }
    String host = a.host().toLowerCase(Locale.ROOT);
    switch (scheme) {
      case "https" -> {}
      case "http" -> {
        if (!isLoopbackHost(host, a.ipv6())) {
          return new Refused("must use https (http only on localhost, 127.0.0.1 or [::1])");
        }
      }
      default -> {
        return new Refused("must use https");
      }
    }
    String port = a.port();
    if ((scheme.equals("https") && port.equals("443")) || (scheme.equals("http") && port.equals("80"))) {
      port = "";
    }
    StringBuilder out = new StringBuilder(scheme).append("://");
    out.append(a.ipv6() ? "[" + host + "]" : host);
    if (!port.isEmpty()) {
      out.append(':').append(port);
    }
    if (!path.equals("/")) {
      out.append(path);
    }
    if (out.length() > MAX_LENGTH) {
      return new Refused("is longer than 500 characters");
    }
    return new Accepted(out.toString());
  }

  private static Authority split(String authority) {
    String noHost = "has no usable host";
    if (authority.startsWith("[")) {
      int end = authority.indexOf(']');
      if (end < 0) {
        return Authority.refused(noHost);
      }
      String host = authority.substring(1, end);
      String after = authority.substring(end + 1);
      if (host.indexOf(':') < 0
          || !host.chars().allMatch(c -> isHex((char) c) || c == ':' || c == '.')
          || ipv6Literal(host) == null) {
        return Authority.refused(noHost);
      }
      String port = "";
      if (!after.isEmpty()) {
        if (!after.startsWith(":") || !digits(after.substring(1))) {
          return Authority.refused("has a malformed port");
        }
        port = after.substring(1);
      }
      return new Authority(host, port, true, "");
    }
    int colon = authority.indexOf(':');
    String host = colon < 0 ? authority : authority.substring(0, colon);
    String port = colon < 0 ? "" : authority.substring(colon + 1);
    if (host.isEmpty()
        || !host.chars().allMatch(c -> isLetter((char) c) || isDigit((char) c) || c == '-' || c == '.' || c == '_')) {
      return Authority.refused(noHost);
    }
    if (colon >= 0 && !digits(port)) {
      return Authority.refused("has a malformed port");
    }
    return new Authority(host, port, false, "");
  }

  /** What is wrong with a path, empty when it is made of "/" and RFC 3986 path characters. */
  private static String checkPath(String path) {
    for (int i = 0; i < path.length(); i++) {
      char c = path.charAt(i);
      if (isLetter(c) || isDigit(c) || PATH_CHARACTERS.indexOf(c) >= 0) {
        continue;
      }
      if (c == '%') {
        if (i + 2 < path.length() && isHex(path.charAt(i + 1)) && isHex(path.charAt(i + 2))) {
          i += 2;
          continue;
        }
        return "has a malformed percent-escape";
      }
      return "has a character in its path that must be percent-encoded";
    }
    return "";
  }

  /**
   * Whether a lower-cased host names this machine, as the platform decides it: {@code localhost},
   * a dotted IPv4 address of {@code 127.0.0.0/8} (four decimal octets without leading zeros, as Go
   * parses them), or an IPv6 loopback address.
   */
  private static boolean isLoopbackHost(String host, boolean ipv6) {
    if (ipv6) {
      InetAddress a = ipv6Literal(host);
      return a != null && a.isLoopbackAddress();
    }
    if (host.equals("localhost")) {
      return true;
    }
    String[] parts = host.split("\\.", -1);
    if (parts.length != 4) {
      return false;
    }
    for (String p : parts) {
      if (p.isEmpty() || p.length() > 3 || !digits(p) || (p.length() > 1 && p.charAt(0) == '0') || Integer.parseInt(p) > 255) {
        return false;
      }
    }
    return parts[0].equals("127");
  }

  /** The address of an IPv6 literal (without brackets), null when it is not one. Never a lookup. */
  private static @Nullable InetAddress ipv6Literal(String host) {
    try {
      return InetAddress.ofLiteral(host);
    } catch (IllegalArgumentException e) {
      return null;
    }
  }

  private static boolean isLetter(char c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
  }

  private static boolean isDigit(char c) {
    return c >= '0' && c <= '9';
  }

  private static boolean isHex(char c) {
    return isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
  }

  private static boolean digits(String s) {
    for (int i = 0; i < s.length(); i++) {
      if (!isDigit(s.charAt(i))) {
        return false;
      }
    }
    return true;
  }
}
