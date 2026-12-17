package io.logres.seroni.doclinks;

import io.logres.seroni.http.Method;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import java.net.URI;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * The test kit of document links (contract section 13): the committed rows without any secret, the
 * links in a rendered body, a visit of a link through the application's routes in process, and
 * whether an answer is the one answer. It has no back door: a test makes links through its use
 * case, as the application does. Expiry is tested by moving the injected clock, never by waiting.
 */
public final class DocumentLinksTesting {

  private static final Pattern LINK =
      Pattern.compile("https?://[^\\s\"'<>]*?/dl_[0-9A-HJKMNP-TV-Z]{13}\\?k=[A-Za-z0-9_-]{43}");

  /**
   * The headers the framework sets differently on every response, whatever the link: the
   * correlation id, {@code traceparent}, and the rate limit's budget of the caller. They tell
   * nothing about a link.
   */
  private static final Set<String> PER_REQUEST =
      Set.of("x-correlation-id", "traceparent", "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset");

  private DocumentLinksTesting() {}

  /**
   * The committed rows, oldest first.
   *
   * @param dataSource the default database
   * @return the rows
   * @throws SQLException on a database error
   */
  public static List<LinkRecord> records(DataSource dataSource) throws SQLException {
    List<LinkRecord> out = new ArrayList<>();
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps =
            c.prepareStatement(
                "SELECT id, client_id, store, object_key, download_name, reference, created_at, expires_at, max_uses, uses,"
                    + " first_used_at, last_used_at, revoked_at, revoked_correlation_id, principal_id, correlation_id"
                    + " FROM fw_document_links ORDER BY id");
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        int max = rs.getInt(9);
        Integer maxUses = rs.wasNull() ? null : max;
        out.add(
            new LinkRecord(
                rs.getString(1),
                rs.getString(2),
                rs.getString(3),
                rs.getString(4),
                rs.getString(5),
                rs.getString(6),
                rs.getTimestamp(7).toInstant(),
                rs.getTimestamp(8).toInstant(),
                maxUses,
                rs.getInt(10),
                instant(rs.getTimestamp(11)),
                instant(rs.getTimestamp(12)),
                instant(rs.getTimestamp(13)),
                rs.getString(14),
                rs.getString(15),
                rs.getString(16)));
      }
    }
    return out;
  }

  private static java.time.@Nullable Instant instant(@Nullable Timestamp t) {
    return t == null ? null : t.toInstant();
  }

  /**
   * The document-link URLs in a rendered body, in order: to take the link out of a {@code MAIL} row
   * that {@code WrittenMail.read} read.
   *
   * @param text the body
   * @return the links
   */
  public static List<String> find(String text) {
    List<String> out = new ArrayList<>();
    Matcher m = LINK.matcher(text);
    while (m.find()) {
      out.add(m.group());
    }
    return out;
  }

  /**
   * Sends {@code GET link} through the application's routes in process (the framework's middleware
   * and the route's rate limit included). Only the link's path and query are sent; its host is not
   * looked at.
   *
   * @param client a client of the application's routes ({@code TestClient.of(app.get(Routes.class))})
   * @param link the link, or the {@code Location} of a redirect to the signed routes
   * @return the answer
   */
  public static TestResponse visit(TestClient client, String link) {
    return visit(client, Method.GET, link, Map.of());
  }

  /**
   * {@link #visit(TestClient, String)} with another method or extra headers ({@code
   * Accept-Language}, a cookie).
   *
   * @param client a client of the application's routes
   * @param method the method
   * @param link the link
   * @param headers the headers to add
   * @return the answer
   */
  public static TestResponse visit(TestClient client, Method method, String link, Map<String, String> headers) {
    String target = link;
    try {
      URI u = URI.create(link);
      if (u.getRawPath() != null) {
        target = u.getRawPath() + (u.getRawQuery() == null ? "" : "?" + u.getRawQuery());
      }
    } catch (IllegalArgumentException e) {
      // not a URI: sent as it is
    }
    TestClient.Call call = client.request(method, target);
    for (Map.Entry<String, String> h : headers.entrySet()) {
      call = call.header(h.getKey(), h.getValue());
    }
    return call.send();
  }

  /**
   * Whether {@code answer} is the one answer with the framework's page: {@code 404}, the module's
   * headers with their values, and the page byte for byte.
   *
   * @param answer the answer
   * @return true for the one answer
   */
  public static boolean isRefused(TestResponse answer) {
    return isRefusedWith(answer, DocumentLinks.defaultRefusalPage());
  }

  /**
   * {@link #isRefused} for an application's own page ({@code refusalPage}).
   *
   * @param answer the answer
   * @param page the page it must carry
   * @return true for the one answer with that page
   */
  public static boolean isRefusedWith(TestResponse answer, byte[] page) {
    if (answer.status() != 404 || !Arrays.equals(answer.bytes(), page)) {
      return false;
    }
    for (Map.Entry<String, String> h : DocumentLinks.refusalHeaders().entrySet()) {
      List<String> got = answer.headerValues(h.getKey());
      if (got.size() != 1 || !got.get(0).equals(h.getValue())) {
        return false;
      }
    }
    return answer.header("Location") == null;
  }

  /**
   * Whether two answers cannot be told apart: the status, every header but the framework's
   * per-request ones (the correlation id, {@code traceparent} and the {@code RateLimit-*} budget),
   * and the body, byte for byte.
   *
   * @param a one answer
   * @param b the other
   * @return true when they are alike
   */
  public static boolean alike(TestResponse a, TestResponse b) {
    return a.status() == b.status() && Arrays.equals(a.bytes(), b.bytes()) && headers(a).equals(headers(b));
  }

  private static Map<String, List<String>> headers(TestResponse r) {
    Map<String, List<String>> out = new TreeMap<>();
    for (Response.Header h : r.headers()) {
      String name = h.name().toLowerCase(Locale.ROOT);
      if (!PER_REQUEST.contains(name)) {
        out.computeIfAbsent(name, k -> new ArrayList<>()).add(h.value());
      }
    }
    return out;
  }
}
