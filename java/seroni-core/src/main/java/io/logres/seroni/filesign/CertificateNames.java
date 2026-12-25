package io.logres.seroni.filesign;

import io.logres.seroni.filesign.CmsVerifier.DerNode;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * Which names a certificate may give to those below it (RFC 5280 §4.2.1.10), read as Go's {@code
 * crypto/x509} reads them: a limit that begins with a period is for subdomains only, a wildcard is
 * excluded when an excluded name is one of those it stands for, and names below any limit must be
 * well formed.
 */
final class CertificateNames {

  /** Comparisons for one signature: both lists are the sender's, and they multiply. */
  static final int MAX_COMPARISONS = 250_000;

  private static final String OID_SUBJECT_ALT_NAME = "2.5.29.17";
  private static final String OID_NAME_CONSTRAINTS = "2.5.29.30";
  private static final int EMAIL = 1;
  private static final int DNS = 2;
  private static final int URI = 6;
  private static final int IP = 7;

  private static final Pattern IPV4 =
      Pattern.compile("(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?:\\.(?!$)|$)){4}");

  /** {@code evaluated} is false when none of the names is of a kind that a limit is checked for. */
  record Names(
      List<String> dns, List<String> emails, List<String> uris, List<byte[]> ips, boolean evaluated) {}

  /** {@code evaluated} is false when it limits a kind that is not checked. */
  record Limits(Subtrees permitted, Subtrees excluded, boolean evaluated) {}

  record Subtrees(
      List<String> dns,
      List<String> emails,
      List<String> uris,
      List<IpRange> ips,
      boolean evaluated) {}

  record IpRange(byte[] address, byte[] mask) {}

  private record Mailbox(String local, String domain) {}

  private interface Match<C> {
    boolean test(C limit, boolean excluded);
  }

  private int comparisons;

  static @Nullable Names names(X509Certificate cert) {
    DerNode seq = extension(cert, OID_SUBJECT_ALT_NAME);
    if (seq == null) {
      return null;
    }
    List<String> dns = new ArrayList<>();
    List<String> emails = new ArrayList<>();
    List<String> uris = new ArrayList<>();
    List<byte[]> ips = new ArrayList<>();
    for (DerNode e : seq.children()) {
      if ((e.tag & 0xc0) != 0x80) {
        throw malformed("invalid subject alternative names");
      }
      switch (e.tag & 0x1f) {
        case DNS -> dns.add(ascii(e));
        case EMAIL -> emails.add(ascii(e));
        case URI -> uris.add(ascii(e));
        case IP -> {
          byte[] ip = e.content();
          if ((ip.length != 4 && ip.length != 16) || isIpv4Mapped(ip)) {
            throw malformed("invalid IP address in the subject alternative names");
          }
          ips.add(ip);
        }
        default -> {}
      }
    }
    boolean evaluated = !(dns.isEmpty() && emails.isEmpty() && uris.isEmpty() && ips.isEmpty());
    return new Names(dns, emails, uris, ips, evaluated);
  }

  static @Nullable Limits limits(X509Certificate cert) {
    DerNode seq = extension(cert, OID_NAME_CONSTRAINTS);
    if (seq == null) {
      return null;
    }
    Subtrees permitted = subtrees(null);
    Subtrees excluded = permitted;
    boolean any = false;
    int last = 0;
    for (DerNode f : seq.children()) {
      if ((f.tag != 0xa0 && f.tag != 0xa1) || f.tag <= last) {
        throw malformed("invalid name constraints");
      }
      last = f.tag;
      any |= f.contentStart < f.end;
      if (f.tag == 0xa0) {
        permitted = subtrees(f);
      } else {
        excluded = subtrees(f);
      }
    }
    if (!any) {
      throw malformed("empty name constraints");
    }
    return new Limits(permitted, excluded, permitted.evaluated() && excluded.evaluated());
  }

  private static Subtrees subtrees(@Nullable DerNode field) {
    List<String> dns = new ArrayList<>();
    List<String> emails = new ArrayList<>();
    List<String> uris = new ArrayList<>();
    List<IpRange> ips = new ArrayList<>();
    boolean evaluated = true;
    for (DerNode subtree : field == null ? List.<DerNode>of() : field.children()) {
      List<DerNode> parts = subtree.children();
      if (parts.isEmpty()) {
        throw malformed("invalid name constraints");
      }
      DerNode base = parts.getFirst();
      switch ((base.tag & 0xc0) == 0x80 ? base.tag & 0x1f : -1) {
        case IP -> {
          byte[] both = base.content();
          int half = both.length / 2;
          byte[] address = java.util.Arrays.copyOf(both, half);
          byte[] mask = java.util.Arrays.copyOfRange(both, half, both.length);
          if ((both.length != 8 && both.length != 32) || !isMask(mask) || isIpv4Mapped(address)) {
            throw malformed("invalid IP address name constraint");
          }
          ips.add(new IpRange(address, mask));
        }
        case DNS -> dns.add(domainLimit(base));
        case URI -> {
          String domain = domainLimit(base);
          if (isIp(domain)) {
            throw malformed("invalid URI name constraint");
          }
          uris.add(domain);
        }
        case EMAIL -> {
          String email = ascii(base);
          if (email.contains("@") ? mailbox(email) == null : !isDomain(email, true)) {
            throw malformed("invalid email name constraint");
          }
          emails.add(email);
        }
        default -> evaluated = false;
      }
    }
    return new Subtrees(dns, emails, uris, ips, evaluated);
  }

  /** Why {@code names} may not stand below a certificate with these limits, or null. */
  @Nullable String violation(Limits limits, Names names) {
    Subtrees permitted = limits.permitted();
    Subtrees excluded = limits.excluded();
    for (byte[] ip : names.ips()) {
      if (!allows(permitted.ips(), excluded.ips(), (range, x) -> inRange(range, ip))) {
        return "IP address";
      }
    }
    for (String name : names.dns()) {
      if (!isDomain(name, false) || !allowsDomain(permitted.dns(), excluded.dns(), name)) {
        return "DNS name";
      }
    }
    for (String uri : names.uris()) {
      String host = host(uri);
      if (host == null || !allowsDomain(permitted.uris(), excluded.uris(), host)) {
        return "URI";
      }
    }
    for (String email : names.emails()) {
      Mailbox box = mailbox(email);
      if (box == null
          || !allows(permitted.emails(), excluded.emails(), (c, x) -> mailboxMatches(c, box, x))) {
        return "email address";
      }
    }
    return null;
  }

  private boolean allowsDomain(List<String> permitted, List<String> excluded, String name) {
    return allows(permitted, excluded, (c, x) -> domainMatches(c, name, x));
  }

  private <C> boolean allows(List<C> permitted, List<C> excluded, Match<C> match) {
    comparisons += permitted.size() + excluded.size();
    if (comparisons > MAX_COMPARISONS) {
      return false;
    }
    if (!permitted.isEmpty() && permitted.stream().noneMatch(c -> match.test(c, false))) {
      return false;
    }
    return excluded.stream().noneMatch(c -> match.test(c, true));
  }

  private static boolean inRange(IpRange range, byte[] ip) {
    if (ip.length != range.address().length) {
      return false;
    }
    for (int i = 0; i < ip.length; i++) {
      if (((ip[i] ^ range.address()[i]) & range.mask()[i]) != 0) {
        return false;
      }
    }
    return true;
  }

  private static boolean domainMatches(String constraint, String name, boolean excluded) {
    if (constraint.isEmpty()) {
      return true;
    }
    String limit = constraint.toLowerCase(Locale.ROOT);
    String domain = name.toLowerCase(Locale.ROOT);
    if (domain.equals(limit) || domain.endsWith(limit.startsWith(".") ? limit : "." + limit)) {
      return true;
    }
    int a = limit.indexOf('.');
    int b = domain.indexOf('.');
    return excluded
        && domain.startsWith("*")
        && a >= 0
        && b >= 0
        && limit.substring(a).equals(domain.substring(b));
  }

  private static boolean mailboxMatches(String constraint, Mailbox box, boolean excluded) {
    return constraint.contains("@")
        ? box.equals(mailbox(constraint))
        : domainMatches(constraint, box.domain(), excluded);
  }

  /** The host that a limit is compared with; none for a URI without one, or with an IP address. */
  private static @Nullable String host(String uri) {
    int start = uri.indexOf("//");
    if (start < 0 || (start > 0 && !isScheme(uri.substring(0, start)))) {
      return null;
    }
    int stop = start + 2;
    while (stop < uri.length() && "/?#".indexOf(uri.charAt(stop)) < 0) {
      stop++;
    }
    String host = uri.substring(start + 2, stop);
    host = host.substring(host.indexOf('@') + 1);
    int colon = host.indexOf(':');
    if (colon >= 0) {
      if (!host.substring(colon + 1).chars().allMatch(c -> c >= '0' && c <= '9')) {
        return null;
      }
      host = host.substring(0, colon);
    }
    boolean odd = host.isEmpty() || host.chars().anyMatch(c -> "@%[]\\".indexOf(c) >= 0);
    return odd || isIp(host) || !isDomain(host, false) ? null : host.toLowerCase(Locale.ROOT);
  }

  private static boolean isScheme(String text) {
    if (text.length() < 2 || !text.endsWith(":") || !isLetter(text.charAt(0))) {
      return false;
    }
    return text.substring(0, text.length() - 1)
        .chars()
        .allMatch(c -> isLetter(c) || (c >= '0' && c <= '9') || "+.-".indexOf(c) >= 0);
  }

  private static boolean isLetter(int c) {
    return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
  }

  /** A mailbox of RFC 2821: the local part without its quotes, the domain in lower case. */
  private static @Nullable Mailbox mailbox(String text) {
    boolean quoted = text.startsWith("\"");
    StringBuilder local = new StringBuilder();
    int i = quoted ? 1 : 0;
    while (true) {
      if (i >= text.length()) {
        return null;
      }
      char c = text.charAt(i);
      if (quoted ? c == '"' : c == '@') {
        break;
      }
      if (c == '\\') {
        if (++i >= text.length()) {
          return null;
        }
        c = text.charAt(i);
        if (quoted && (c == 0 || c == '\n' || c == '\r')) {
          return null;
        }
      } else if (quoted
          ? c == 0 || c == '\t' || c == '\n' || c == '\r'
          : !isLetter(c) && !(c >= '0' && c <= '9') && "!#$%&'*+-/=?^_`{|}~.".indexOf(c) < 0) {
        return null;
      }
      local.append(c);
      i++;
    }
    if (quoted && (++i >= text.length() || text.charAt(i) != '@')) {
      return null;
    }
    String name = local.toString();
    if (!quoted
        && (name.isEmpty() || name.startsWith(".") || name.endsWith(".") || name.contains(".."))) {
      return null;
    }
    String domain = text.substring(i + 1);
    return domain.contains("@") || !isDomain(domain, false)
        ? null
        : new Mailbox(name, domain.toLowerCase(Locale.ROOT));
  }

  private static String domainLimit(DerNode base) {
    String domain = ascii(base);
    if (!isDomain(domain, true)) {
      throw malformed("invalid domain name constraint");
    }
    return domain;
  }

  private static boolean isDomain(String name, boolean limit) {
    if (name.isEmpty()) {
      return true;
    }
    String labels = limit && name.startsWith(".") ? name.substring(1) : name;
    return !labels.isEmpty()
        && labels.chars().allMatch(c -> c > 0x20 && c < 0x7f)
        && !labels.startsWith(".")
        && !labels.endsWith(".")
        && !labels.contains("..");
  }

  private static boolean isIp(String text) {
    if (!text.contains(":")) {
      return IPV4.matcher(text).matches();
    }
    try {
      // With a colon in it this never asks a name server.
      InetAddress.getByName(text);
      return true;
    } catch (UnknownHostException e) {
      return false;
    }
  }

  private static boolean isMask(byte[] mask) {
    boolean ended = false;
    for (byte b : mask) {
      for (int bit = 7; bit >= 0; bit--) {
        boolean one = (b >> bit & 1) != 0;
        if (one && ended) {
          return false;
        }
        ended |= !one;
      }
    }
    return true;
  }

  private static boolean isIpv4Mapped(byte[] ip) {
    if (ip.length != 16 || ip[10] != -1 || ip[11] != -1) {
      return false;
    }
    for (int i = 0; i < 10; i++) {
      if (ip[i] != 0) {
        return false;
      }
    }
    return true;
  }

  private static String ascii(DerNode node) {
    byte[] bytes = node.content();
    for (byte b : bytes) {
      if (b < 0) {
        throw malformed("a name in a certificate is not ASCII");
      }
    }
    return new String(bytes, StandardCharsets.US_ASCII);
  }

  /** The value of an extension that is a SEQUENCE. */
  private static @Nullable DerNode extension(X509Certificate cert, String oid) {
    byte[] octets = cert.getExtensionValue(oid);
    if (octets == null) {
      return null;
    }
    DerNode value = CmsVerifier.parseDer(CmsVerifier.parseDer(octets).content());
    if (value.tag != 0x30) {
      throw malformed("invalid extension " + oid);
    }
    return value;
  }

  private static FileSignException malformed(String why) {
    return new FileSignException(FileSignException.REASON_MALFORMED, why);
  }
}
