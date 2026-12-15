package io.logres.seroni.doclinks;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.objectstore.ListOptions;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStoreUnsupportedException;
import io.logres.seroni.objectstore.ObjectStream;
import io.logres.seroni.objectstore.Page;
import io.logres.seroni.objectstore.ReadUrlOptions;
import io.logres.seroni.objectstore.SignedUrl;
import io.logres.seroni.pipeline.Middleware;
import io.logres.seroni.pipeline.Pipeline;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import java.security.MessageDigest;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * The route (contract section 5): {@code GET {path}/{id}} behind the rate limit, and every other
 * method of that path answered {@code 405} without reading anything.
 */
final class LinkRoute {

  // the outcomes and reasons of a request (contract section 11): label values and span attributes,
  // never in the answer
  static final String REDIRECTED = "redirected";
  static final String REFUSED = "refused";
  static final String FAILED = "failed";

  static final String MALFORMED = "malformed";
  static final String UNKNOWN = "unknown"; // no row, or a wrong secret
  static final String EXPIRED = "expired";
  static final String USED_UP = "used_up";
  static final String REVOKED = "revoked";
  static final String NOT_SERVED = "not_served";
  static final String MISSING = "missing";
  static final String RACED = "raced";

  static final String CACHE_CONTROL = "private, no-store";
  static final String REFERRER_POLICY = "no-referrer";
  static final String ROBOTS_TAG = "noindex, nofollow";
  static final String REFUSAL_CSP =
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  static final String REFUSAL_TYPE = "text/html; charset=utf-8";

  /** The framework's page of the one answer: Go's {@code defaultRefusalPage}, byte for byte. */
  static final byte[] DEFAULT_REFUSAL_PAGE =
      LinkText.utf8(
          """
          <!DOCTYPE html>
          <html lang="en">
          <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <meta name="robots" content="noindex, nofollow">
          <title>This link is not valid</title>
          <style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#222}</style>
          </head>
          <body>
          <h1>This link is not valid</h1>
          <p>The link is not valid or has expired. The sender can send you a new one.</p>
          </body>
          </html>
          """);

  /** What a secret is compared with when there is no row, so "no row" and "wrong secret" cost the same. */
  private static final byte[] FIXED_HASH = LinkText.sha256(LinkText.utf8("fw document links: no such link"));

  private static final String READ =
      "SELECT client_id, token_hash, store, object_key, download_name, expires_at, max_uses, uses, revoked_at FROM fw_document_links WHERE id = ?";

  /** Counts a use, checking again everything the route decided from the row. */
  private static final String COUNT =
      """
      UPDATE fw_document_links
      SET uses = uses + 1, first_used_at = COALESCE(first_used_at, ?), last_used_at = ?
      WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND (max_uses IS NULL OR uses < max_uses)
      RETURNING uses""";

  private final DocumentLinks links;
  private final Pipeline<Request, Response> limited;

  LinkRoute(DocumentLinks links, Middleware<Request, Response> limit) {
    this.links = links;
    this.limited = Pipeline.of(List.of(limit), this::serveLink);
  }

  /** Step 1: {@code GET} only. The rest runs behind the rate limit, whose answer keeps the headers. */
  Response get(Request request) throws Exception {
    return guarded(limited.handle(request));
  }

  /** Every other method: {@code 405} with {@code Allow: GET}, before the rate limit, reading nothing. */
  Response notAllowed(Request request) {
    return guarded(
        HttpErrors.error(405, "METHOD_NOT_ALLOWED", "method not allowed for this path").header("Allow", "GET"));
  }

  private static Response guarded(Response response) {
    return response.header("Cache-Control", CACHE_CONTROL).header("Referrer-Policy", REFERRER_POLICY);
  }

  /** The row a request reads. */
  private record Found(
      String client,
      byte[] hash,
      String store,
      String key,
      @Nullable String download,
      Instant expiresAt,
      @Nullable Integer maxUses,
      int uses,
      @Nullable Instant revokedAt) {}

  /** Steps 3 to 9 (contract section 5.1), after the method check and the rate limit. */
  Response serveLink(Request request) {
    String rawId = request.pathParam("id");
    boolean idOk = LinkText.validId(rawId);
    byte[] secret = LinkText.parseSecret(request.rawQuery());
    Span span = Trace.current();
    String id = idOk ? rawId : null;
    if (id != null) {
      span.set(Attr.string("fw.document_link.id", id));
    }
    if (id == null || secret == null) {
      return refuse(request, MALFORMED, id);
    }
    Found f;
    try {
      f = read(id);
    } catch (SQLException e) {
      return fail(id, "read", e.getMessage());
    }
    byte[] given = LinkText.sha256(secret);
    byte[] want = f != null && f.hash().length == 32 ? f.hash() : FIXED_HASH;
    boolean same = MessageDigest.isEqual(given, want);
    Instant now = links.clock().instant();
    if (f == null || !same) {
      return refuse(request, UNKNOWN, id);
    }
    if (f.revokedAt() != null) {
      return refuse(request, REVOKED, id);
    }
    if (!f.expiresAt().isAfter(now)) {
      return refuse(request, EXPIRED, id);
    }
    Integer max = f.maxUses();
    if (max != null && f.uses() >= max) {
      return refuse(request, USED_UP, id);
    }
    ClientGate gate = links.settings().gate();
    if (gate != null) {
      ClientId client;
      try {
        client = new ClientId(f.client());
      } catch (IllegalArgumentException e) {
        return refuse(request, NOT_SERVED, id);
      }
      List<ClientId> active;
      try {
        active = gate.onlyActive(List.of(client));
      } catch (Exception e) {
        return fail(id, "client gate", String.valueOf(e.getMessage()));
      }
      if (!active.contains(client)) {
        return refuse(request, NOT_SERVED, id);
      }
    }
    ObjectStore store;
    try {
      store = links.stores().get(f.store());
    } catch (IllegalArgumentException e) {
      DocumentLinks.LOG.atWarn()
          .addKeyValue("link_id", id)
          .addKeyValue("store", f.store())
          .log("a document link names an object store this application does not have");
      return refuse(request, MISSING, id);
    }
    boolean there;
    try {
      there = present(store, f.key());
    } catch (RuntimeException e) {
      return fail(id, "look-up", STORE_FAILURE);
    }
    if (!there) {
      return refuse(request, MISSING, id);
    }
    ReadUrlOptions options = ReadUrlOptions.defaults().withExpiry(DocumentLinks.REDIRECT_EXPIRY);
    String download = f.download();
    if (download != null) {
      options = options.withDownloadName(download);
    }
    SignedUrl signed;
    try {
      signed = ObjectStoreCapabilities.readUrl(store, f.key(), options);
    } catch (RuntimeException e) {
      return fail(id, "sign", STORE_FAILURE);
    }
    Integer uses;
    try {
      uses = count(id, given, now);
    } catch (SQLException e) {
      return fail(id, "count", e.getMessage());
    }
    if (uses == null) {
      return refuse(request, RACED, id);
    }
    links.requests.labels(REDIRECTED, "").inc();
    span.set(Attr.string("fw.document_link.outcome", REDIRECTED));
    DocumentLinks.LOG.atInfo()
        .addKeyValue("link_id", id)
        .addKeyValue("client", f.client())
        .addKeyValue("uses", uses)
        .log("document link used");
    return Response.seeOther(signed.url())
        .header("X-Robots-Tag", ROBOTS_TAG)
        .header("X-Content-Type-Options", "nosniff");
  }

  private @Nullable Found read(String id) throws SQLException {
    try (Connection c = links.dataSource().getConnection();
        PreparedStatement ps = c.prepareStatement(READ)) {
      ps.setString(1, id);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          return null;
        }
        int max = rs.getInt(7);
        Integer maxUses = rs.wasNull() ? null : max;
        Timestamp revoked = rs.getTimestamp(9);
        return new Found(
            rs.getString(1),
            rs.getBytes(2),
            rs.getString(3),
            rs.getString(4),
            rs.getString(5),
            rs.getTimestamp(6).toInstant(),
            maxUses,
            rs.getInt(8),
            revoked == null ? null : revoked.toInstant());
      }
    }
  }

  /** Step 8: the new count of uses, or null when no row changed (a race, or a revocation meanwhile). */
  private @Nullable Integer count(String id, byte[] hash, Instant now) throws SQLException {
    Timestamp at = Timestamp.from(now);
    try (Connection c = links.dataSource().getConnection();
        PreparedStatement ps = c.prepareStatement(COUNT)) {
      ps.setTimestamp(1, at);
      ps.setTimestamp(2, at);
      ps.setString(3, id);
      ps.setBytes(4, hash);
      ps.setTimestamp(5, at);
      try (ResultSet rs = ps.executeQuery()) {
        return rs.next() ? rs.getInt(1) : null;
      }
    }
  }

  /**
   * Whether a value is stored under the key: a listing of one entry, or, for a store that cannot
   * list, opening it.
   */
  private static boolean present(ObjectStore store, String key) {
    try {
      Page page = ObjectStoreCapabilities.list(store, ListOptions.under(key).withLimit(1));
      return !page.entries().isEmpty() && page.entries().get(0).key().equals(key);
    } catch (ObjectStoreUnsupportedException e) {
      Optional<ObjectStream> opened = ObjectStoreCapabilities.open(store, key);
      if (opened.isEmpty()) {
        return false;
      }
      try {
        opened.get().close();
      } catch (java.io.IOException ignored) {
        // the stream was only opened to see that the value is there
      }
      return true;
    }
  }

  /** What is kept of an object store's error: its text names the key. */
  private static final String STORE_FAILURE = "an object store failure (its text is withheld: it names the key)";

  /** The one answer (contract section 5.3); why is recorded on the server only. */
  private Response refuse(Request request, String reason, @Nullable String id) {
    links.requests.labels(REFUSED, reason).inc();
    Trace.current().set(Attr.string("fw.document_link.outcome", REFUSED), Attr.string("fw.document_link.reason", reason));
    var line = DocumentLinks.LOG.atDebug().addKeyValue("reason", reason);
    if (id != null) {
      line = line.addKeyValue("link_id", id);
    }
    line.log("document link refused");
    byte[] page = null;
    Function<Locale, byte @Nullable []> custom = links.settings().page();
    if (custom != null) {
      String lang = LinkText.language(request.header("Accept-Language"));
      page = custom.apply(lang.isEmpty() ? Locale.ROOT : Locale.forLanguageTag(lang));
    }
    if (page == null || page.length == 0) {
      page = DEFAULT_REFUSAL_PAGE;
    }
    Response response = Response.bytes(404, REFUSAL_TYPE, page);
    for (Map.Entry<String, String> h : DocumentLinks.refusalHeaders().entrySet()) {
      response = response.header(h.getKey(), h.getValue());
    }
    return response.header("Content-Length", Integer.toString(page.length));
  }

  /**
   * A failure of the database, the store or the client gate: {@code 503 UNAVAILABLE} with {@code
   * Retry-After}, as the framework answers it, logged at WARN with a text that holds no secret, key
   * or reference. No use was spent.
   */
  private Response fail(String id, String step, @Nullable String text) {
    links.requests.labels(FAILED, "").inc();
    Trace.current().set(Attr.string("fw.document_link.outcome", FAILED));
    DocumentLinks.LOG.atWarn()
        .addKeyValue("link_id", id)
        .addKeyValue("step", step)
        .log("doclinks: the {} failed, no use was spent: {}", step, text);
    return HttpErrors.error(503, "UNAVAILABLE", "a service this request needs is unavailable").header("Retry-After", "1");
  }
}
