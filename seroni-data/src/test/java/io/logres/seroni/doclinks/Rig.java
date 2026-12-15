package io.logres.seroni.doclinks;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.database.Database;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.http.ratelimit.KeyResolvers;
import io.logres.seroni.http.ratelimit.MemoryRateLimiter;
import io.logres.seroni.http.ratelimit.RateLimit;
import io.logres.seroni.http.ratelimit.RateLimitPolicy;
import io.logres.seroni.mail.MailType;
import io.logres.seroni.mail.Mails;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreFactories;
import io.logres.seroni.objectstore.ObjectStores;
import io.logres.seroni.objectstore.routes.ObjectRoutes;
import io.logres.seroni.partitions.Partitions;
import io.logres.seroni.usecase.AggregateId;
import io.logres.seroni.usecase.Authorize;
import io.logres.seroni.usecase.ConflictPolicy;
import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import io.logres.seroni.usecase.EventType;
import io.logres.seroni.usecase.Events;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCase;
import io.logres.seroni.usecase.UseCaseResult;
import io.logres.seroni.usecase.UseCases;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Consumer;
import java.util.function.Function;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * The application of the module's tests, the Go build's harness ({@code harness_test.go}): a use
 * case that sends an invoice, whose plan the test decides, the module's route and the object
 * routes behind a {@link TestClient}, a memory store that signs ({@code invoices}) and one that
 * cannot ({@code plain}), the mail module writing {@code MAIL} rows, and a stand-in for the client
 * lifecycle's registry.
 */
final class Rig implements AutoCloseable {

  static final Instant T0 = Instant.parse("2026-12-04T09:00:00Z");
  static final String BASE_URL = "https://app.example.test";
  static final String INVOICE_KEY = "clients/acme/invoices/inv-1.pdf";

  static final MailType INVOICE_ISSUED = MailType.of("orders:billing:invoice:issued", "Invoice issued", "Sent with the invoice's link.");
  static final EventType ISSUED = new EventType("orders", "billing", "invoice", "issued");

  static final Context ACME = Context.of(new ClientId("acme")).withPrincipal(new PrincipalId("usr_ann"));
  static final Context BETA = Context.of(new ClientId("beta")).withPrincipal(new PrincipalId("usr_bob"));

  record InvoiceId(String value) implements AggregateId {}

  record Issued(EventMetadata metadata, String id) implements DomainEvent {}

  /** What a test's use case decides: the module steps added to its plan. */
  @FunctionalInterface
  interface Steps {
    Plan<Issued> addTo(Context cx, Plan<Issued> plan) throws Exception;
  }

  /** A clock the test moves. */
  static final class TestClock implements InstantSource {
    private final AtomicReference<Instant> now;

    TestClock(Instant start) {
      this.now = new AtomicReference<>(start);
    }

    @Override
    public Instant instant() {
      return now.get();
    }

    void advance(Duration by) {
      now.updateAndGet(i -> i.plus(by));
    }
  }

  /** A stand-in for the client lifecycle's registry. */
  static final class Gate implements ClientGate {
    final Set<String> held = ConcurrentHashMap.newKeySet();
    volatile @Nullable Exception broken;

    void hold(String client, boolean value) {
      if (value) {
        held.add(client);
      } else {
        held.remove(client);
      }
    }

    @Override
    public List<ClientId> onlyActive(Collection<ClientId> clients) throws Exception {
      Exception b = broken;
      if (b != null) {
        throw b;
      }
      return clients.stream().filter(c -> !held.contains(c.value())).toList();
    }
  }

  /** What the rig is started with. */
  static final class Options {
    Map<String, String> env = new HashMap<>();
    Consumer<DocumentLinks.Builder> module = b -> {};
    boolean noTable;
    boolean noLimit;
    @Nullable Gate gate;
    @Nullable Function<Locale, byte @Nullable []> page;
    int perHour = 10_000;
    List<Consumer<App>> extraDeclare = new ArrayList<>();

    Options env(String key, String value) {
      env.put(key, value);
      return this;
    }
  }

  record Services(
      Database db,
      DocumentLinks links,
      ObjectStores stores,
      Mails mails,
      UseCases useCases,
      Events events,
      Routes routes) {}

  private static volatile @Nullable PostgresFixture pg;
  private static final AtomicInteger NEXT = new AtomicInteger();

  static synchronized PostgresFixture pg() {
    PostgresFixture p = pg;
    if (p == null) {
      p = PostgresFixture.start();
      pg = p;
    }
    return p;
  }

  final TestClock clock = new TestClock(T0);
  final Running<Services> app;
  final DocumentLinks links;
  final DataSource dataSource;
  final ObjectStores stores;
  final Mails mails;
  final UseCases useCases;
  final UseCase<Steps, Issued> send;
  final UseCase<Steps, Issued> retried;
  final TestClient client;

  private Rig(Options o, Path dir) throws Exception {
    PostgresFixture p = pg();
    String name = "doclinks_" + NEXT.incrementAndGet();
    p.createDatabase(name);
    Files.createDirectories(dir);
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          default: main
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(p.jdbcUrl(name), p.username(), p.password()));
    Map<String, String> env = new HashMap<>();
    env.put("APP_ENV", "test");
    env.put("MAIL_DRIVER", "platform");
    env.put("DOCUMENT_LINKS_PUBLIC_BASE_URL", BASE_URL);
    env.put("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", BASE_URL);
    env.putAll(o.env);
    env.values().removeIf(String::isEmpty);

    App fw =
        App.create(
            "orders",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(env)
                .instantSource(clock)
                .shutdownHook(false)
                .build());
    Databases.declare(fw);
    UseCases.declare(fw);
    Partitions.declare(fw);
    ObjectStores.declare(fw);
    o.extraDeclare.forEach(c -> c.accept(fw));
    Mails.Declared mailDecl = Mails.declare(fw, INVOICE_ISSUED);
    DocumentLinks.declare(fw);

    this.app =
        fw.start(
            b -> {
              Routes routes = new Routes("test");
              Databases dbs = Databases.build(b);
              Database db = dbs.defaultInstance();
              OutboxWriter outbox = OutboxWriter.create(b);
              UseCases useCases = UseCases.build(b, db, outbox);
              Events events = Events.create(b);
              Partitions.Builder pb = Partitions.builder(b, dbs);
              if (!o.noTable) {
                pb.table(DocumentLinks.table());
              }
              Partitions partitions = pb.build();
              ObjectStores stores =
                  ObjectStores.builder(b)
                      .store("invoices", ObjectStoreFactories.memory())
                      .storeFactory("plain", plain())
                      .defaultStore("invoices")
                      .build();
              ObjectRoutes.mount(stores, routes);
              Mails mails = Mails.build(b, mailDecl, db, outbox);
              DocumentLinks.Builder dlb = DocumentLinks.builder(b, db, partitions, stores);
              if (!o.noLimit) {
                MemoryRateLimiter limiter =
                    MemoryRateLimiter.create(
                        "document-links",
                        new RateLimitPolicy(o.perHour, Duration.ofHours(1), o.perHour));
                dlb.limit(RateLimit.by(limiter, KeyResolvers.clientAddress()).build());
              }
              if (o.gate != null) {
                dlb.clientGate(o.gate);
              }
              if (o.page != null) {
                dlb.refusalPage(o.page);
              }
              o.module.accept(dlb);
              DocumentLinks links = dlb.mount(routes);
              return new Services(db, links, stores, mails, useCases, events, routes);
            });
    try {
      Services s = app.services();
      this.links = s.links();
      this.dataSource = s.db().dataSource();
      this.stores = s.stores();
      this.mails = s.mails();
      this.useCases = s.useCases();
      Events events = s.events();
      AtomicInteger invoices = new AtomicInteger();
      Function<ConflictPolicy, UseCase<Steps, Issued>> define =
          policy ->
              UseCase.named("send-invoice", Steps.class, Issued.class)
                  .authorize(Authorize.PUBLIC)
                  .conflict(policy)
                  .execute(
                      (cx, steps) -> {
                        String id = "inv_" + invoices.incrementAndGet();
                        return steps.addTo(cx, Plan.emit(new Issued(events.metadata(cx, ISSUED, new InvoiceId(id)), id)));
                      });
      this.send = define.apply(ConflictPolicy.fail());
      this.retried = define.apply(ConflictPolicy.retry(3, Duration.ofMillis(1)));
      this.client = TestClient.of(s.routes());
    } catch (RuntimeException e) {
      app.close();
      throw e;
    }
  }

  static Rig start(Options o, Path dir) throws Exception {
    return new Rig(o, dir);
  }

  static Rig start(Path dir) throws Exception {
    return new Rig(new Options(), dir);
  }

  /** Starts a rig and returns what start-up refused, or fails. */
  static List<String> refused(Options o, Path dir) throws Exception {
    try {
      new Rig(o, dir).close();
    } catch (StartupException e) {
      List<String> out = new ArrayList<>();
      e.problems().forEach(p -> out.add(p.toString()));
      return out;
    }
    throw new AssertionError("start-up was not refused");
  }

  @Override
  public void close() {
    app.close();
  }

  /** A store whose driver cannot sign URLs: a memory store behind the plain interface. */
  static ObjectStores.BootFactory plain() {
    return (name, boot) -> {
      ObjectStore inner = ObjectStoreFactories.memory().create(name, boot);
      return new ObjectStore() {
        @Override
        public String name() {
          return inner.name();
        }

        @Override
        public void put(String key, byte[] content) {
          inner.put(key, content);
        }

        @Override
        public Optional<byte[]> get(String key) {
          return inner.get(key);
        }

        @Override
        public void delete(String key) {
          inner.delete(key);
        }
      };
    };
  }

  /** Stores a document in {@code invoices}. */
  void put(String key, String content) {
    ObjectStores s = stores;
    assertThat(s).isNotNull();
    s.get("invoices").put(key, content.getBytes(StandardCharsets.UTF_8), "application/pdf");
  }

  /** Runs the use case with the test's steps. */
  UseCaseResult<Issued> run(Context cx, Steps steps) {
    return useCases.run(send, cx, steps);
  }

  /** Makes and commits one link through the use case, and returns it. */
  DocumentLink link(Context cx, Document doc, String reference, LinkOptions options) {
    AtomicReference<DocumentLink> made = new AtomicReference<>();
    UseCaseResult<Issued> r =
        run(
            cx,
            (c, plan) -> {
              DocumentLink k = links.create(c, doc, reference, options);
              made.set(k);
              return k.addTo(plan);
            });
    assertThat(r).as("making a link").isInstanceOf(UseCaseResult.Committed.class);
    return made.get();
  }

  DocumentLink link(Context cx, Document doc, String reference) {
    return link(cx, doc, reference, LinkOptions.defaults());
  }

  /** Runs the use case with a revocation. */
  void revoke(Context cx, Revocation which) {
    UseCaseResult<Issued> r = run(cx, (c, plan) -> links.revoke(c, which).addTo(plan));
    assertThat(r).as("revoking").isInstanceOf(UseCaseResult.Committed.class);
  }

  TestResponse visit(String url) {
    return DocumentLinksTesting.visit(client, url);
  }

  int count(String sql, Object... args) throws SQLException {
    try (Connection c = dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement(sql)) {
      for (int i = 0; i < args.length; i++) {
        ps.setObject(i + 1, args[i]);
      }
      try (ResultSet rs = ps.executeQuery()) {
        rs.next();
        return rs.getInt(1);
      }
    }
  }

  static String secretOf(String url) {
    return url.substring(url.indexOf("?k=") + 3);
  }
}
