package io.logres.seroni.doclinks;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Setting;
import io.logres.seroni.config.SettingStatus;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Ids;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.doclinks.InvalidDocumentLinkException.Reason;
import io.logres.seroni.http.Method;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.Routes;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.objectstore.ObjectKeys;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStoreUnsupportedException;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.objectstore.ReadUrlOptions;
import io.logres.seroni.partitions.Interval;
import io.logres.seroni.partitions.Key;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.partitions.Retention;
import io.logres.seroni.partitions.Table;
import io.logres.seroni.pipeline.Middleware;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.Tx;
import java.net.URI;
import java.net.URISyntaxException;
import java.security.SecureRandom;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Function;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The built document-links module (contract sections 4 to 7), from {@code
 * app.get(DocumentLinks.class)}: it makes links ({@link #create}), writes one outside a use case
 * ({@link #write}) and revokes them ({@link #revoke}); the module serves the route.
 */
public final class DocumentLinks {

  /** The module's id; it claims the configuration component {@code document-links}. */
  public static final String ID = "document-links";

  /** {@code document-links.path}'s default. */
  public static final String DEFAULT_PATH = "/document-links";

  /**
   * {@code document-links.public-base-url}: where readers reach the application. Unset or blank, it
   * is {@code auth.public-base-url}.
   */
  public static final Setting<String> PUBLIC_BASE_URL =
      Setting.string("document-links.public-base-url")
          .describedAs(
              "Where readers reach the application: an absolute https URL without query or fragment (http only when APP_ENV is local or test). Defaults to auth.public-base-url.");

  /** {@code document-links.path}: the route's base path. */
  public static final Setting<String> PATH =
      Setting.string("document-links.path")
          .withDefault(DEFAULT_PATH)
          .describedAs("The base path of the document-link route: literal segments, starting with / and not ending with one.");

  private static final Pattern LITERAL_PATH = Pattern.compile("(/[A-Za-z0-9][A-Za-z0-9._-]*)+");
  private static final ClientId PREFIX_CHECK_CLIENT = new ClientId("client-prefix-check");

  /**
   * {@code clients/{client}/}, the layout of the client-lifecycle exports and purge prefixes: the
   * default client prefix.
   *
   * @param client the client
   * @return the prefix
   */
  public static String defaultClientPrefix(ClientId client) {
    return "clients/" + client.value() + "/";
  }

  /** What is wrong with a public base URL; null when nothing is. */
  static @Nullable String checkBaseUrl(String raw, boolean local) {
    URI u;
    try {
      u = new URI(raw);
    } catch (URISyntaxException e) {
      return "must be an absolute URL without user, query or fragment";
    }
    if (u.getHost() == null
        || u.getRawUserInfo() != null
        || u.getRawQuery() != null
        || u.getRawFragment() != null
        || raw.contains("?")) {
      return "must be an absolute URL without user, query or fragment";
    }
    String scheme = u.getScheme();
    if ("https".equals(scheme) || ("http".equals(scheme) && local)) {
      return null;
    }
    if ("http".equals(scheme)) {
      return "must be https (http is allowed only when APP_ENV is local or test)";
    }
    return "must be an https URL";
  }

  /** Partition table declaration for {@code fw_document_links}. */
  public static Table table() {
    return Table.named(TABLE_NAME)
        .by(Key.byId(ID_PREFIX))
        .interval(Interval.WEEK)
        .ahead(4)
        .retention(Retention.dropAfter(RETENTION));
  }

  /** Declares {@code document-links.*} settings and the {@code fw_document_links} migration. */
  public static void declare(App app) {
    Declarer d = app.module(ID);
    d.claimComponent(ID);
    d.declare(PUBLIC_BASE_URL);
    d.declare(PATH);
    MigrationSet.contribute(d, DocumentLinks.class, "db/migration/document-links");
  }

  /** Starts a linear builder for {@link DocumentLinks}. */
  public static Builder builder(
      Boot boot, Database database, Partitions partitions, ObjectStores stores) {
    return new Builder(boot, database, partitions, stores);
  }

  /** Linear builder for {@link DocumentLinks}. */
  public static final class Builder {
    private final Boot boot;
    private final Database database;
    private final Partitions partitions;
    private final ObjectStores stores;
    private @Nullable Middleware<Request, Response> limit;
    private Function<ClientId, String> prefix = DocumentLinks::defaultClientPrefix;
    private @Nullable ClientGate clientGate;
    private @Nullable Function<Locale, byte @Nullable []> page;

    private Builder(Boot boot, Database database, Partitions partitions, ObjectStores stores) {
      this.boot = boot;
      this.database = database;
      this.partitions = partitions;
      this.stores = stores;
    }

    public Builder limit(Middleware<Request, Response> value) {
      this.limit = value;
      return this;
    }

    public Builder clientPrefix(Function<ClientId, String> value) {
      this.prefix = value;
      return this;
    }

    public Builder clientGate(@Nullable ClientGate value) {
      this.clientGate = value;
      return this;
    }

    public Builder refusalPage(@Nullable Function<Locale, byte @Nullable []> value) {
      this.page = value;
      return this;
    }

    /** Builds {@link DocumentLinks} and mounts {@code GET {path}/{id}} onto {@code routes}. */
    public DocumentLinks mount(Routes routes) {
      Config config = boot.config();
      List<Problem> problems = new ArrayList<>();
      String env = config.environment();
      boolean local = env.equals("local") || env.equals("test");
      String base = publicBaseUrl(config);
      if (base.isEmpty()) {
        problems.add(
            Problem.of(
                ID,
                PUBLIC_BASE_URL.key(),
                "no public base URL: set document-links.public-base-url (or auth.public-base-url), where readers reach the application"));
      } else {
        String wrong = checkBaseUrl(base, local);
        if (wrong != null) {
          problems.add(Problem.of(ID, PUBLIC_BASE_URL.key(), wrong));
        }
      }
      String path = config.get(PATH);
      if (!LITERAL_PATH.matcher(path).matches()) {
        problems.add(
            Problem.of(
                ID,
                PATH.key(),
                "must be literal segments, starting with / and not ending with one, such as /document-links"));
      }
      if (limit == null) {
        problems.add(
            Problem.of(
                ID,
                null,
                "no rate limit: give DocumentLinks.builder(...).limit(...)"));
      }
      if (!partitions.tables().contains(TABLE_NAME)) {
        problems.add(
            Problem.of(
                ID,
                TABLE_NAME,
                "the table "
                    + TABLE_NAME
                    + " is not registered with the partition manager: add Partitions.builder(...).table(DocumentLinks.table())"));
      }
      String answer = prefix.apply(PREFIX_CHECK_CLIENT);
      if (!answer.endsWith("/") || answer.equals("/")) {
        problems.add(
            Problem.of(
                ID,
                null,
                "the client prefix function must answer a prefix that ends with / (for a test client it answered \""
                    + answer
                    + "\")"));
      }
      if (!problems.isEmpty() || limit == null) {
        throw new StartupException(problems);
      }
      Metrics metrics = boot.metrics();
      DocumentLinks links =
          new DocumentLinks(
              database.pooledDataSource(),
              stores,
              signingStores(stores),
              boot.clock(),
              boot.ids(),
              new Settings(LinkText.base(base, path), path, prefix, clientGate, page),
              metrics.counter("fw_document_links_created_total", "Document links written."),
              metrics.counter("fw_document_links_revoked_total", "Document links revoked (rows)."),
              metrics.counter(
                  "fw_document_links_requests_total",
                  "Requests of the document-link route, by outcome (redirected, refused, failed) and, for a refusal, its reason.",
                  "outcome",
                  "reason"));
      LinkRoute route = new LinkRoute(links, limit);
      Routes own = routes.forModule(ID);
      String pattern = links.settings().path() + "/{id}";
      for (Method m : Method.values()) {
        own.add(m, pattern, m == Method.GET ? route::get : route::notAllowed);
      }
      return links;
    }

    private static Set<String> signingStores(ObjectStores stores) {
      Set<String> out = new HashSet<>();
      for (String name : stores.names()) {
        try {
          ObjectStoreCapabilities.readUrl(
              stores.get(name),
              "document-links/probe",
              ReadUrlOptions.defaults().withExpiry(REDIRECT_EXPIRY));
          out.add(name);
        } catch (ObjectStoreUnsupportedException e) {
          // cannot sign
        } catch (RuntimeException e) {
          out.add(name);
        }
      }
      return out;
    }

    private static String publicBaseUrl(Config config) {
      String own = config.find(PUBLIC_BASE_URL).orElse("").strip();
      if (!own.isEmpty()) {
        return own;
      }
      for (SettingStatus s : config.statuses()) {
        String value = s.value();
        if (s.key().equals("auth.public-base-url") && value != null) {
          return value.strip();
        }
      }
      return "";
    }
  }

  /** The table of the links. */
  public static final String TABLE_NAME = "fw_document_links";

  /** The prefix of a link's id: {@code dl_<TSID>}. The table is partitioned on it. */
  public static final String ID_PREFIX = "dl";

  /**
   * How long the signed URL of a redirect works: made for one request, never cached or reused.
   */
  public static final Duration REDIRECT_EXPIRY = Duration.ofMinutes(1);

  /** A link's expiry when the options do not name one. */
  public static final Duration DEFAULT_EXPIRY = Duration.ofDays(30);

  /** The shortest expiry. */
  public static final Duration MIN_EXPIRY = Duration.ofHours(1);

  /** The longest expiry. */
  public static final Duration MAX_EXPIRY = Duration.ofDays(90);

  /** The highest use limit. */
  public static final int MAX_USES_LIMIT = 1000;

  /**
   * How long a partition of the table is kept: the longest expiry and 15 days in which support can
   * still see that a link expired or was used. The module's, not the application's: shorter would
   * drop live links.
   */
  public static final Duration RETENTION = Duration.ofDays(105);

  static final Logger LOG = LoggerFactory.getLogger(DocumentLinks.class);

  private static final SecureRandom RANDOM = new SecureRandom();

  private static final String INSERT =
      """
      INSERT INTO fw_document_links (id, client_id, token_hash, store, object_key, download_name, reference,
          created_at, expires_at, max_uses, principal_id, correlation_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""";

  /** What the module was built with. */
  record Settings(
      String base,
      String path,
      Function<ClientId, String> prefix,
      @Nullable ClientGate gate,
      @Nullable Function<Locale, byte @Nullable []> page) {}

  private final DataSource dataSource;
  private final ObjectStores stores;
  private final Set<String> signs;
  private final InstantSource clock;
  private final Ids ids;
  private final Settings settings;
  private final Counter created;
  private final Counter revoked;
  final Counter requests;

  DocumentLinks(
      DataSource dataSource,
      ObjectStores stores,
      Set<String> signs,
      InstantSource clock,
      Ids ids,
      Settings settings,
      Counter created,
      Counter revoked,
      Counter requests) {
    this.dataSource = dataSource;
    this.stores = stores;
    this.signs = Set.copyOf(signs);
    this.clock = clock;
    this.ids = ids;
    this.settings = settings;
    this.created = created;
    this.revoked = revoked;
    this.requests = requests;
  }

  /**
   * The framework's page of the one answer: short HTML, no script, no external resource, nothing
   * about the link. The same bytes as Go's {@code doclinks.DefaultRefusalPage}.
   *
   * @return the page
   */
  public static byte[] defaultRefusalPage() {
    return LinkRoute.DEFAULT_REFUSAL_PAGE.clone();
  }

  /**
   * The headers of the one answer, beside those the framework sets on every response (the
   * correlation id, {@code traceparent}) and {@code Content-Length}.
   *
   * @return the headers and their values
   */
  public static Map<String, String> refusalHeaders() {
    Map<String, String> h = new LinkedHashMap<>();
    h.put("Cache-Control", LinkRoute.CACHE_CONTROL);
    h.put("Referrer-Policy", LinkRoute.REFERRER_POLICY);
    h.put("X-Robots-Tag", LinkRoute.ROBOTS_TAG);
    h.put("X-Content-Type-Options", "nosniff");
    h.put("Content-Type", LinkRoute.REFUSAL_TYPE);
    h.put("Content-Security-Policy", LinkRoute.REFUSAL_CSP);
    return h;
  }

  /**
   * Makes a link to {@code document} with the default options (30 days, no use limit).
   *
   * @param context the use case's {@code Context}: the link is its client's
   * @param document the store, the key and the download name
   * @param reference what the link is about, as the message's reference
   * @return the link, not yet written
   * @throws InvalidDocumentLinkException when the link is refused
   */
  public DocumentLink create(Context context, Document document, String reference) {
    return create(context, document, reference, LinkOptions.defaults());
  }

  /**
   * Makes a link to {@code document} for the {@code Context}'s client (contract section 4). It
   * writes nothing: add {@link DocumentLink#addTo} (or its {@link DocumentLink#step()}) to the plan,
   * or write it with {@link #write} in the caller's transaction. Call it in {@code execute}, once
   * per message: a retried attempt runs {@code execute} again and makes a new link, and the
   * discarded attempt's row was never committed. It makes no call to a store or the database.
   *
   * @param context the use case's {@code Context}: the link is its client's
   * @param document the store, the key (under the client's prefix) and the download name
   * @param reference what the link is about, normally the message's reference ({@code
   *     invoice:inv_...}): revocation finds links by it. Ids, never a person's data
   * @param options the expiry and the use limit
   * @return the link, not yet written
   * @throws InvalidDocumentLinkException when the link is refused; it names the field, never its
   *     value
   */
  public DocumentLink create(Context context, Document document, String reference, LinkOptions options) {
    ClientId client = context.client();
    if (client.equals(ClientId.PLATFORM)) {
      throw new InvalidDocumentLinkException(Reason.NO_CLIENT, "client");
    }
    if (!stores.names().contains(document.store())) {
      throw new InvalidDocumentLinkException(Reason.UNKNOWN_STORE, "store");
    }
    if (!signs.contains(document.store())) {
      throw new InvalidDocumentLinkException(Reason.CANNOT_SIGN, "store");
    }
    try {
      ObjectKeys.check(document.key());
    } catch (IllegalArgumentException e) {
      throw new InvalidDocumentLinkException(Reason.INVALID_KEY, "key");
    }
    if (!document.key().startsWith(settings.prefix().apply(client))) {
      throw new InvalidDocumentLinkException(Reason.KEY_OUTSIDE_CLIENT, "key");
    }
    String download = document.downloadAs();
    if (download != null && download.isEmpty()) {
      download = null;
    }
    if (download != null) {
      try {
        ObjectStoreCapabilities.checkDownloadName(download);
      } catch (IllegalArgumentException e) {
        throw new InvalidDocumentLinkException(Reason.INVALID_DOWNLOAD_NAME, "download name");
      }
    }
    if (!LinkText.validReference(reference)) {
      throw new InvalidDocumentLinkException(Reason.INVALID_REFERENCE, "reference");
    }
    Duration expiry = options.expiry();
    if (expiry.compareTo(MIN_EXPIRY) < 0 || expiry.compareTo(MAX_EXPIRY) > 0) {
      throw new InvalidDocumentLinkException(Reason.INVALID_EXPIRY, "expiry");
    }
    Integer maxUses = options.maxUses();
    if (maxUses != null && (maxUses < 1 || maxUses > MAX_USES_LIMIT)) {
      throw new InvalidDocumentLinkException(Reason.INVALID_MAX_USES, "use limit");
    }
    byte[] secret = new byte[LinkText.SECRET_BYTES];
    RANDOM.nextBytes(secret);
    String id = ids.generate(ID_PREFIX);
    Instant now = clock.instant();
    PrincipalId principal = context.principal();
    DocumentLink.Row row =
        new DocumentLink.Row(
            client.value(),
            LinkText.sha256(secret),
            document.store(),
            document.key(),
            download,
            reference,
            now,
            now.plus(expiry),
            maxUses,
            principal == null ? null : principal.value(),
            context.correlationId().value());
    return new DocumentLink(this, context, id, LinkText.url(settings.base(), id, secret), row);
  }

  /**
   * Writes the link's row in {@code tx}, a transaction the caller owns, beside the message that
   * carries the link, for a receiver that only notifies (contract section 4.1; with {@code
   * Mails.send}). A use case adds {@link DocumentLink#addTo} instead. It is counted and logged when
   * it is written, since the module cannot see the caller's commit. There is no way to write a link
   * in a transaction of its own.
   *
   * @param tx the caller's transaction
   * @param link the link
   * @throws SQLException on a database error
   * @throws IllegalArgumentException when the link was made by another {@code DocumentLinks}
   */
  public void write(Tx tx, DocumentLink link) throws SQLException {
    if (link.links() != this) {
      throw new IllegalArgumentException("doclinks: the link was made by another DocumentLinks");
    }
    insert(tx.connection(), link);
    reportCreated(link);
  }

  void insert(Connection connection, DocumentLink link) throws SQLException {
    DocumentLink.Row r = link.row();
    try (PreparedStatement ps = connection.prepareStatement(INSERT)) {
      ps.setString(1, link.id());
      ps.setString(2, r.client());
      ps.setBytes(3, r.hash());
      ps.setString(4, r.store());
      ps.setString(5, r.key());
      ps.setString(6, r.download());
      ps.setString(7, r.reference());
      ps.setTimestamp(8, Timestamp.from(r.createdAt()));
      ps.setTimestamp(9, Timestamp.from(r.expiresAt()));
      if (r.maxUses() == null) {
        ps.setNull(10, Types.INTEGER);
      } else {
        ps.setInt(10, r.maxUses());
      }
      ps.setString(11, r.principal());
      ps.setString(12, r.correlation());
      ps.executeUpdate();
    }
  }

  void reportCreated(DocumentLink link) {
    created.inc();
    DocumentLink.Row r = link.row();
    LOG.atInfo()
        .addKeyValue("link_id", link.id())
        .addKeyValue("client", r.client())
        .addKeyValue("store", r.store())
        .addKeyValue("expires_at", r.expiresAt().toString())
        .log("document link created");
  }

  /**
   * The plan step that revokes the links {@code which} reaches, for the {@code Context}'s client only
   * (contract section 7): a statement that sets {@code revoked_at} (from the injected clock, when it
   * runs) on those of the client's links that exist when it runs and are not revoked yet, in the use
   * case that withdraws the document, and once the run commits counts them ({@code
   * fw_document_links_revoked_total}) and logs {@code document links revoked}. A link made later
   * under the same reference, even in the same plan after this step, is not revoked; revoking
   * nothing is not an error. A revoked link gets the one answer at once, on every replica.
   *
   * @param context the use case's {@code Context}
   * @param which the link by id, or the links by reference
   * @return the step, to add with {@link RevokeStep#addTo}
   * @throws InvalidDocumentLinkException {@code NO_CLIENT}, {@code INVALID_ID} or {@code
   *     INVALID_REFERENCE}
   */
  public RevokeStep revoke(Context context, Revocation which) {
    if (context.client().equals(ClientId.PLATFORM)) {
      throw new InvalidDocumentLinkException(Reason.NO_CLIENT, "client");
    }
    String column;
    String value;
    switch (which) {
      case Revocation.ById byId -> {
        if (!LinkText.validId(byId.id())) {
          throw new InvalidDocumentLinkException(Reason.INVALID_ID, "id");
        }
        column = "id";
        value = byId.id();
      }
      case Revocation.ByReference byRef -> {
        if (!LinkText.validReference(byRef.reference())) {
          throw new InvalidDocumentLinkException(Reason.INVALID_REFERENCE, "reference");
        }
        column = "reference";
        value = byRef.reference();
      }
    }
    String client = context.client().value();
    String correlation = context.correlationId().value();
    String sql =
        "UPDATE fw_document_links SET revoked_at = ?, revoked_correlation_id = ? WHERE client_id = ? AND "
            + column
            + " = ? AND revoked_at IS NULL";
    AtomicLong count = new AtomicLong();
    ModuleStep statement =
        ModuleStep.statement(
            context,
            tx -> {
              try (PreparedStatement ps = tx.connection().prepareStatement(sql)) {
                ps.setTimestamp(1, Timestamp.from(clock.instant()));
                ps.setString(2, correlation);
                ps.setString(3, client);
                ps.setString(4, value);
                count.set(ps.executeUpdate());
              }
            });
    ModuleStep report =
        ModuleStep.afterCommit(
            () -> {
              long n = count.get();
              if (n == 0) {
                return;
              }
              revoked.inc(n);
              LOG.atInfo().addKeyValue("client", client).addKeyValue("revoked", n).log("document links revoked");
            });
    return new RevokeStep(ModuleStep.steps(statement, report));
  }

  // ---- for the route -------------------------------------------------------------------------

  DataSource dataSource() {
    return dataSource;
  }

  ObjectStores stores() {
    return stores;
  }

  InstantSource clock() {
    return clock;
  }

  Settings settings() {
    return settings;
  }
}
