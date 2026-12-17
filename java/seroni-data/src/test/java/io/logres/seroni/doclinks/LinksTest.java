package io.logres.seroni.doclinks;

import static io.logres.seroni.doclinks.Rig.ACME;
import static io.logres.seroni.doclinks.Rig.BASE_URL;
import static io.logres.seroni.doclinks.Rig.BETA;
import static io.logres.seroni.doclinks.Rig.INVOICE_ISSUED;
import static io.logres.seroni.doclinks.Rig.INVOICE_KEY;
import static io.logres.seroni.doclinks.Rig.T0;
import static io.logres.seroni.doclinks.Rig.secretOf;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowableOfType;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.LogCapture;
import io.logres.seroni.doclinks.InvalidDocumentLinkException.Reason;
import io.logres.seroni.http.Method;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.mail.Address;
import io.logres.seroni.mail.Mail;
import io.logres.seroni.mail.WrittenMail;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.MetricsSnapshot;
import io.logres.seroni.usecase.ModuleStep;
import io.logres.seroni.usecase.Tx;
import io.logres.seroni.usecase.UseCaseResult;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.json.JsonMapper;

/**
 * Document links through the use case and the route (contract sections 4 to 11), as the Go build's
 * {@code links_test.go}.
 */
class LinksTest {

  @TempDir Path dir;

  static Document invoice() {
    return Document.of("invoices", INVOICE_KEY);
  }

  static long exp(String location) {
    for (String p : URI.create(location).getRawQuery().split("&")) {
      if (p.startsWith("exp=")) {
        return Long.parseLong(p.substring(4));
      }
    }
    throw new AssertionError("no exp");
  }

  static double metric(Rig r, String name, String... labels) {
    for (MetricsSnapshot.Family f : r.app.metrics().snapshot().families()) {
      if (f.name().equals(name)) {
        for (MetricsSnapshot.Sample s : f.samples()) {
          if (s.labelValues().equals(List.of(labels))) {
            return s.value();
          }
        }
      }
    }
    return 0;
  }

  @Test
  void aLinkIsWrittenWithItsMailAndRedirectsToAFreshSignedUrl() throws Exception {
    try (LogCapture logs = LogCapture.start();
        Rig r = Rig.start(dir)) {
      r.put(INVOICE_KEY, "%PDF invoice");
      AtomicReference<DocumentLink> made = new AtomicReference<>();
      UseCaseResult<Rig.Issued> result =
          r.run(
              ACME,
              (cx, plan) -> {
                DocumentLink link =
                    r.links.create(
                        cx,
                        Document.of("invoices", INVOICE_KEY).downloadAs("invoice-2026-11.pdf"),
                        "invoice:inv-1",
                        LinkOptions.expiresIn(Duration.ofDays(30)));
                made.set(link);
                Mail mail =
                    Mail.builder(INVOICE_ISSUED)
                        .to(Address.of("customer@example.test"))
                        .subject("Your invoice")
                        .text("Your invoice: " + link.url())
                        .html("<a href=\"" + link.url() + "\">Your invoice</a>")
                        .reference("invoice:inv-1")
                        .build();
                return link.addTo(plan).andStep(r.mails.mail(cx, mail));
              });
      assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
      DocumentLink link = made.get();
      assertThat(link.url()).startsWith(BASE_URL + "/document-links/" + link.id() + "?k=");
      assertThat(link.url()).hasSize((BASE_URL + "/document-links/").length() + 16 + 3 + 43);

      List<LinkRecord> records = DocumentLinksTesting.records(r.dataSource);
      assertThat(records).hasSize(1);
      LinkRecord rec = records.get(0);
      assertThat(rec.id()).isEqualTo(link.id());
      assertThat(rec.client()).isEqualTo("acme");
      assertThat(rec.store()).isEqualTo("invoices");
      assertThat(rec.key()).isEqualTo(INVOICE_KEY);
      assertThat(rec.downloadName()).isEqualTo("invoice-2026-11.pdf");
      assertThat(rec.reference()).isEqualTo("invoice:inv-1");
      assertThat(rec.createdAt()).isEqualTo(T0);
      assertThat(rec.expiresAt()).isEqualTo(T0.plus(Duration.ofDays(30)));
      assertThat(rec.maxUses()).isNull();
      assertThat(rec.uses()).isZero();
      assertThat(rec.principalId()).isEqualTo("usr_ann");
      assertThat(rec.correlationId()).isNotEmpty();

      // the link is in the mail, and only there
      List<WrittenMail> rows = WrittenMail.read(r.dataSource);
      assertThat(rows).hasSize(1);
      assertThat(DocumentLinksTesting.find(rows.get(0).item().path("text").asString(""))).containsExactly(link.url());
      assertThat(DocumentLinksTesting.find(rows.get(0).item().path("html").asString(""))).containsExactly(link.url());

      // a visit answers a redirect to a signed URL made now, valid one minute
      r.clock.advance(Duration.ofHours(1));
      TestResponse v = r.visit(link.url());
      assertThat(v.status()).isEqualTo(303);
      assertThat(v.bytes()).isEmpty();
      assertThat(v.header("Cache-Control")).isEqualTo("private, no-store");
      assertThat(v.header("Referrer-Policy")).isEqualTo("no-referrer");
      assertThat(v.header("X-Robots-Tag")).isEqualTo("noindex, nofollow");
      assertThat(v.header("X-Content-Type-Options")).isEqualTo("nosniff");
      String location = v.header("Location");
      assertThat(location).startsWith(BASE_URL + "/object-stores/invoices?");
      assertThat(exp(location)).as("the signed URL expires one minute from now").isEqualTo(T0.plus(Duration.ofMinutes(61)).getEpochSecond());

      // the signed URL serves the document as a download
      TestResponse doc = r.visit(location);
      assertThat(doc.status()).isEqualTo(200);
      assertThat(doc.body()).isEqualTo("%PDF invoice");
      assertThat(doc.header("Content-Disposition")).isEqualTo("attachment; filename=\"invoice-2026-11.pdf\"");

      r.clock.advance(Duration.ofSeconds(1));
      TestResponse again = r.visit(link.url());
      assertThat(again.status()).isEqualTo(303);
      assertThat(again.header("Location")).as("a second visit gets a URL of its own").isNotEqualTo(location);

      LinkRecord used = DocumentLinksTesting.records(r.dataSource).get(0);
      assertThat(used.uses()).isEqualTo(2);
      assertThat(used.firstUsedAt()).isEqualTo(T0.plus(Duration.ofHours(1)));
      assertThat(used.lastUsedAt()).isEqualTo(T0.plus(Duration.ofHours(1)).plusSeconds(1));
      assertThat(metric(r, "fw_document_links_created_total")).isEqualTo(1);
      assertThat(metric(r, "fw_document_links_requests_total", "redirected", "")).isEqualTo(2);

      String text = logs.text();
      assertThat(text).doesNotContain(secretOf(link.url())).doesNotContain(location).doesNotContain(INVOICE_KEY);
      assertThat(logs.lines("document link created", "link_id=" + link.id())).hasSize(1);
      assertThat(logs.lines("document link used", "link_id=" + link.id())).hasSize(2);
    }
  }

  @Test
  void everyRefusalIsTheOneAnswer() throws Exception {
    Rig.Gate gate = new Rig.Gate();
    Rig.Options o = new Rig.Options();
    o.gate = gate;
    try (LogCapture logs = LogCapture.start();
        Rig r = Rig.start(o, dir)) {
      r.put(INVOICE_KEY, "x");
      r.put("clients/beta/invoices/b.pdf", "x");
      DocumentLink good = r.link(ACME, invoice(), "invoice:good");
      DocumentLink expired = r.link(ACME, invoice(), "invoice:expired", LinkOptions.expiresIn(Duration.ofHours(1)));
      DocumentLink revoked = r.link(ACME, invoice(), "invoice:revoked");
      r.revoke(ACME, Revocation.byReference("invoice:revoked"));
      DocumentLink usedUp = r.link(ACME, invoice(), "invoice:used-up", LinkOptions.defaults().maxUses(1));
      assertThat(r.visit(usedUp.url()).status()).as("the first use").isEqualTo(303);
      DocumentLink missing = r.link(ACME, Document.of("invoices", "clients/acme/invoices/never-written.pdf"), "invoice:missing");
      DocumentLink held = r.link(BETA, Document.of("invoices", "clients/beta/invoices/b.pdf"), "invoice:held");
      gate.hold("beta", true);
      r.clock.advance(Duration.ofHours(1)); // the expired link's expiry is now

      String base = BASE_URL + "/document-links/";
      String secret = secretOf(good.url());
      Map<String, String> cases = new LinkedHashMap<>();
      cases.put("expired", expired.url());
      cases.put("revoked", revoked.url());
      cases.put("used up", usedUp.url());
      cases.put("missing value", missing.url());
      cases.put("client not served", held.url());
      cases.put("unknown id", base + "dl_" + "0".repeat(13) + "?k=" + secret);
      cases.put("wrong secret", base + good.id() + "?k=" + secretOf(expired.url()));
      cases.put("no k", base + good.id());
      cases.put("k twice", good.url() + "&k=" + secret);
      cases.put("k too short", base + good.id() + "?k=" + secret.substring(1));
      cases.put("k not canonical", base + good.id() + "?k=" + secret.substring(0, 42) + "_");
      cases.put("id lower case", base + good.id().toLowerCase(Locale.ROOT) + "?k=" + secret);
      cases.put("id not a link's", base + "run_" + good.id().substring(3) + "?k=" + secret);
      TestResponse first = null;
      for (Map.Entry<String, String> c : cases.entrySet()) {
        TestResponse v = r.visit(c.getValue());
        assertThat(DocumentLinksTesting.isRefused(v)).as(c.getKey() + ": the one answer, " + v.status() + " " + v.headers()).isTrue();
        if (first != null) {
          assertThat(DocumentLinksTesting.alike(first, v)).as(c.getKey() + ": cannot be told apart from another refusal").isTrue();
        }
        first = v;
      }
      // the link that is fine still works, and a refusal spent nothing
      assertThat(r.visit(good.url()).status()).isEqualTo(303);
      assertThat(r.count("SELECT uses FROM fw_document_links WHERE id = ?", usedUp.id())).isEqualTo(1);
      // the reasons are on the server
      for (String reason : List.of("malformed", "unknown", "expired", "used_up", "revoked", "not_served", "missing")) {
        assertThat(logs.lines("document link refused", "reason=" + reason)).as(reason).isNotEmpty();
        assertThat(metric(r, "fw_document_links_requests_total", "refused", reason)).as(reason).isPositive();
      }
      // a held client that returns is served again
      gate.hold("beta", false);
      assertThat(r.visit(held.url()).status()).isEqualTo(303);
    }
  }

  @Test
  void otherMethodsAre405AndSpendNothing() throws Exception {
    try (Rig r = Rig.start(dir)) {
      r.put(INVOICE_KEY, "x");
      DocumentLink k = r.link(ACME, invoice(), "invoice:1", LinkOptions.defaults().maxUses(1));
      for (Method m : List.of(Method.HEAD, Method.POST, Method.PUT, Method.PATCH, Method.DELETE, Method.OPTIONS)) {
        TestResponse v = DocumentLinksTesting.visit(r.client, m, k.url(), Map.of());
        assertThat(v.status()).as(m.name()).isEqualTo(405);
        assertThat(v.header("Allow")).as(m.name()).isEqualTo("GET");
        assertThat(v.header("Cache-Control")).as(m.name()).isEqualTo("private, no-store");
        assertThat(v.header("Referrer-Policy")).as(m.name()).isEqualTo("no-referrer");
      }
      assertThat(r.count("SELECT uses FROM fw_document_links")).as("another method spent a use").isZero();
      assertThat(r.visit(k.url()).status()).isEqualTo(303);
    }
  }

  @Test
  void theRateLimitAnswers429BeforeReadingTheLink() throws Exception {
    Rig.Options o = new Rig.Options();
    o.perHour = 2;
    try (Rig r = Rig.start(o, dir)) {
      r.put(INVOICE_KEY, "x");
      DocumentLink k = r.link(ACME, invoice(), "invoice:1");
      for (int i = 0; i < 2; i++) {
        assertThat(r.visit(k.url()).status()).as("within the limit").isEqualTo(303);
      }
      TestResponse v = r.visit(k.url());
      assertThat(v.status()).isEqualTo(429);
      assertThat(v.header("Retry-After")).isNotEmpty();
      assertThat(v.header("Cache-Control")).isEqualTo("private, no-store");
      assertThat(v.header("Referrer-Policy")).isEqualTo("no-referrer");
      assertThat(r.count("SELECT uses FROM fw_document_links")).as("a limited request spent a use").isEqualTo(2);
    }
  }

  @Test
  void aFailureIs503AndSpendsNoUse() throws Exception {
    Rig.Gate gate = new Rig.Gate();
    Rig.Options o = new Rig.Options();
    o.gate = gate;
    try (Rig r = Rig.start(o, dir)) {
      r.put(INVOICE_KEY, "x");
      DocumentLink k = r.link(ACME, invoice(), "invoice:1", LinkOptions.defaults().maxUses(1));
      gate.broken = new SQLException("the registry is down");
      TestResponse v = r.visit(k.url());
      assertThat(v.status()).isEqualTo(503);
      assertThat(v.tree().path("error").asString()).isEqualTo("UNAVAILABLE");
      assertThat(v.header("Retry-After")).isEqualTo("1");
      assertThat(v.header("Cache-Control")).isEqualTo("private, no-store");
      assertThat(r.count("SELECT uses FROM fw_document_links")).as("a failure spent a use").isZero();
      assertThat(metric(r, "fw_document_links_requests_total", "failed", "")).isEqualTo(1);
      gate.broken = null;
      assertThat(r.visit(k.url()).status()).isEqualTo(303);
    }
  }

  @Test
  void usesAreCountedExactlyUnderTheLimit() throws Exception {
    try (Rig r = Rig.start(dir)) {
      r.put(INVOICE_KEY, "x");
      DocumentLink k = r.link(ACME, invoice(), "invoice:1", LinkOptions.defaults().maxUses(3));
      Map<Integer, AtomicInteger> statuses = new ConcurrentHashMap<>();
      try (ExecutorService pool = Executors.newFixedThreadPool(12)) {
        List<Future<?>> done = new ArrayList<>();
        for (int i = 0; i < 12; i++) {
          done.add(pool.submit(() -> statuses.computeIfAbsent(r.visit(k.url()).status(), s -> new AtomicInteger()).incrementAndGet()));
        }
        for (Future<?> f : done) {
          f.get();
        }
      }
      assertThat(statuses.get(303)).as("redirects").hasValue(3);
      assertThat(statuses.get(404)).as("refusals").hasValue(9);
      assertThat(r.count("SELECT uses FROM fw_document_links")).as("the count is exact").isEqualTo(3);
    }
  }

  @Test
  void expiryIsTheInjectedClock() throws Exception {
    try (Rig r = Rig.start(dir)) {
      r.put(INVOICE_KEY, "x");
      DocumentLink k = r.link(ACME, invoice(), "invoice:1", LinkOptions.expiresIn(Duration.ofHours(1)));
      r.clock.advance(Duration.ofMinutes(59).plusSeconds(59));
      assertThat(r.visit(k.url()).status()).as("before the expiry").isEqualTo(303);
      r.clock.advance(Duration.ofSeconds(1));
      assertThat(DocumentLinksTesting.isRefused(r.visit(k.url()))).as("at the expiry").isTrue();
      // the default is 30 days
      DocumentLink d = r.link(ACME, invoice(), "invoice:2");
      LinkRecord rec = DocumentLinksTesting.records(r.dataSource).stream().filter(x -> x.id().equals(d.id())).findFirst().orElseThrow();
      assertThat(rec.expiresAt()).isEqualTo(r.clock.instant().plus(DocumentLinks.DEFAULT_EXPIRY));
    }
  }

  @Test
  void revocationReachesOnlyTheClientsLinksThatExist() throws Exception {
    try (LogCapture logs = LogCapture.start();
        Rig r = Rig.start(dir)) {
      r.put(INVOICE_KEY, "x");
      r.put("clients/beta/x.pdf", "x");
      DocumentLink a1 = r.link(ACME, invoice(), "invoice:1");
      DocumentLink a2 = r.link(ACME, invoice(), "invoice:1");
      DocumentLink other = r.link(ACME, invoice(), "invoice:2");
      DocumentLink b1 = r.link(BETA, Document.of("invoices", "clients/beta/x.pdf"), "invoice:1");
      // revoke the old links and send a new one, in one plan: the new one is not revoked
      AtomicReference<DocumentLink> fresh = new AtomicReference<>();
      UseCaseResult<Rig.Issued> result =
          r.run(
              ACME,
              (cx, plan) -> {
                RevokeStep revoke = r.links.revoke(cx, Revocation.byReference("invoice:1"));
                DocumentLink k = r.links.create(cx, invoice(), "invoice:1");
                fresh.set(k);
                return k.addTo(revoke.addTo(plan));
              });
      assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
      assertThat(r.visit(a1.url()).status()).as("a revoked link").isEqualTo(404);
      assertThat(r.visit(a2.url()).status()).as("a revoked link").isEqualTo(404);
      assertThat(r.visit(other.url()).status()).as("another reference").isEqualTo(303);
      assertThat(r.visit(b1.url()).status()).as("another client").isEqualTo(303);
      assertThat(r.visit(fresh.get().url()).status()).as("a later step").isEqualTo(303);
      for (LinkRecord rec : DocumentLinksTesting.records(r.dataSource)) {
        if (rec.id().equals(a1.id()) || rec.id().equals(a2.id())) {
          assertThat(rec.revokedAt()).isEqualTo(T0);
          assertThat(rec.revokedCorrelationId()).isNotEmpty();
        }
      }
      assertThat(metric(r, "fw_document_links_revoked_total")).isEqualTo(2);
      // by id, of another client's link: nothing; of the client's own: revoked; again: nothing, no error
      r.revoke(BETA, Revocation.byId(other.id()));
      assertThat(r.visit(other.url()).status()).as("a client revoked another client's link").isEqualTo(303);
      r.revoke(ACME, Revocation.byId(other.id()));
      r.revoke(ACME, Revocation.byId(other.id()));
      r.revoke(ACME, Revocation.byReference("invoice:none"));
      assertThat(r.visit(other.url()).status()).as("revocation by id").isEqualTo(404);
      assertThat(metric(r, "fw_document_links_revoked_total")).isEqualTo(3);
      assertThat(logs.lines("document links revoked", "client=acme")).hasSize(2);

      // refusals of revoke
      record Case(Context cx, Revocation which, Reason want) {}
      Map<String, Case> refusals = new LinkedHashMap<>();
      refusals.put("platform", new Case(Context.of(ClientId.PLATFORM), Revocation.byReference("x"), Reason.NO_CLIENT));
      refusals.put("malformed id", new Case(ACME, Revocation.byId("dl_nope"), Reason.INVALID_ID));
      refusals.put("control in reference", new Case(ACME, Revocation.byReference("bad\nref"), Reason.INVALID_REFERENCE));
      refusals.put("run id", new Case(ACME, Revocation.byId("run_" + a1.id().substring(3)), Reason.INVALID_ID));
      refusals.put("long reference", new Case(ACME, Revocation.byReference("é".repeat(256)), Reason.INVALID_REFERENCE));
      refusals.forEach(
          (name, c) -> {
            InvalidDocumentLinkException e =
                catchThrowableOfType(InvalidDocumentLinkException.class, () -> r.links.revoke(c.cx(), c.which()));
            assertThat(e).as(name).isNotNull();
            assertThat(e.reason()).as(name).isEqualTo(c.want());
          });
    }
  }

  @Test
  void createRefusesAndNamesTheFieldNotTheValue() throws Exception {
    try (Rig r = Rig.start(dir)) {
      Document good = invoice();
      Context c1 = Context.of(new ClientId("c1"));
      record Case(Context cx, Document doc, String ref, LinkOptions opts, Reason want) {}
      LinkOptions d = LinkOptions.defaults();
      Map<String, Case> cases = new LinkedHashMap<>();
      cases.put("platform client", new Case(Context.of(ClientId.PLATFORM), Document.of("invoices", "clients/_platform/x"), "r", d, Reason.NO_CLIENT));
      cases.put("unknown store", new Case(ACME, Document.of("secret-store-name", INVOICE_KEY), "r", d, Reason.UNKNOWN_STORE));
      cases.put("cannot sign", new Case(ACME, Document.of("plain", INVOICE_KEY), "r", d, Reason.CANNOT_SIGN));
      cases.put("invalid key", new Case(ACME, Document.of("invoices", "clients/acme/../x"), "r", d, Reason.INVALID_KEY));
      cases.put("another client's key", new Case(ACME, Document.of("invoices", "clients/beta/x.pdf"), "r", d, Reason.KEY_OUTSIDE_CLIENT));
      cases.put("a longer client id", new Case(c1, Document.of("invoices", "clients/c10/x.pdf"), "r", d, Reason.KEY_OUTSIDE_CLIENT));
      cases.put("download name", new Case(ACME, invoice().downloadAs("a/b.pdf"), "r", d, Reason.INVALID_DOWNLOAD_NAME));
      cases.put("empty reference", new Case(ACME, good, "", d, Reason.INVALID_REFERENCE));
      cases.put("control in reference", new Case(ACME, good, "invoice:\u0001", d, Reason.INVALID_REFERENCE));
      cases.put("reference too long", new Case(ACME, good, "x".repeat(256), d, Reason.INVALID_REFERENCE));
      cases.put("a lone surrogate", new Case(ACME, good, "invoice:\uD800", d, Reason.INVALID_REFERENCE));
      cases.put("expiry too short", new Case(ACME, good, "r", LinkOptions.expiresIn(Duration.ofMinutes(59)), Reason.INVALID_EXPIRY));
      cases.put("expiry too long", new Case(ACME, good, "r", LinkOptions.expiresIn(Duration.ofDays(91)), Reason.INVALID_EXPIRY));
      cases.put("expiry zero", new Case(ACME, good, "r", LinkOptions.expiresIn(Duration.ZERO), Reason.INVALID_EXPIRY));
      cases.put("no uses", new Case(ACME, good, "r", d.maxUses(0), Reason.INVALID_MAX_USES));
      cases.put("too many uses", new Case(ACME, good, "r", d.maxUses(1001), Reason.INVALID_MAX_USES));
      cases.forEach(
          (name, c) -> {
            InvalidDocumentLinkException e =
                catchThrowableOfType(InvalidDocumentLinkException.class, () -> r.links.create(c.cx(), c.doc(), c.ref(), c.opts()));
            assertThat(e).as(name).isNotNull().isInstanceOf(IllegalArgumentException.class);
            assertThat(e.reason()).as(name).isEqualTo(c.want());
            assertThat(e.getMessage()).as(name).doesNotContain("secret-store-name").doesNotContain("clients/").doesNotContain("invoice:");
          });
      // the bounds themselves are allowed; 255 code points of a reference are too
      for (LinkOptions opts :
          List.of(LinkOptions.expiresIn(Duration.ofHours(1)).maxUses(1), LinkOptions.expiresIn(Duration.ofDays(90)).maxUses(1000))) {
        assertThat(r.links.create(ACME, good, "é".repeat(255), opts).id()).startsWith("dl_");
      }
    }
  }

  @Test
  void aLinkPrintsRedactedAndRefusesJson() throws Exception {
    try (LogCapture logs = LogCapture.start();
        Rig r = Rig.start(dir)) {
      DocumentLink k = r.links.create(ACME, invoice(), "invoice:1");
      String want = "[document link " + k.id() + "]";
      String secret = secretOf(k.url());
      record Holder(DocumentLink link) {}
      List<String> printed = new ArrayList<>(List.of(k.toString(), String.valueOf(k), "" + k, String.format("%s", k), new Holder(k).toString()));
      org.slf4j.LoggerFactory.getLogger(LinksTest.class).atInfo().addKeyValue("link", k).log("printed {}", k);
      printed.add(String.join("\n", logs.lines("printed")));
      for (String p : printed) {
        assertThat(p).contains(want).doesNotContain(secret);
      }
      JsonMapper json = JsonMapper.builder().build();
      assertThatThrownBy(() -> json.writeValueAsString(k)).as("a link written as JSON").isNotNull();
      assertThatThrownBy(() -> json.writeValueAsString(new Holder(k))).as("a link inside a value written as JSON").isNotNull();
    }
  }

  @Test
  void writeWritesTheRowInTheCallersTransaction() throws Exception {
    try (Rig r = Rig.start(dir)) {
      r.put(INVOICE_KEY, "x");
      DocumentLink k = r.links.create(ACME, invoice(), "invoice:1");
      Mail mail = Mail.builder(INVOICE_ISSUED).to(Address.of("customer@example.test")).subject("Invoice").text(k.url()).build();
      // rolled back: nothing
      try (Connection c = r.dataSource.getConnection()) {
        c.setAutoCommit(false);
        r.links.write(Tx.of(c), k);
        c.rollback();
      }
      assertThat(r.count("SELECT count(*) FROM fw_document_links")).as("a rolled-back link").isZero();
      try (Connection c = r.dataSource.getConnection()) {
        c.setAutoCommit(false);
        r.links.write(Tx.of(c), k);
        r.mails.send(Tx.of(c), ACME, mail);
        c.commit();
      }
      assertThat(r.visit(k.url()).status()).as("a written link").isEqualTo(303);
      assertThat(WrittenMail.read(r.dataSource)).hasSize(1);
      // a link of another DocumentLinks is refused
      try (Rig other = Rig.start(dir.resolve("other"))) {
        DocumentLink foreign = other.links.create(ACME, invoice(), "invoice:1");
        try (Connection c = r.dataSource.getConnection()) {
          c.setAutoCommit(false);
          assertThatThrownBy(() -> r.links.write(Tx.of(c), foreign)).isInstanceOf(IllegalArgumentException.class);
          c.rollback();
        }
      }
    }
  }

  @Test
  void aRetriedAttemptMakesANewLinkAndOnlyTheCommittedOneWorks() throws Exception {
    try (LogCapture logs = LogCapture.start();
        Rig r = Rig.start(dir)) {
      r.put(INVOICE_KEY, "x");
      List<DocumentLink> made = new CopyOnWriteArrayList<>();
      AtomicInteger attempt = new AtomicInteger();
      UseCaseResult<Rig.Issued> result =
          r.useCases.run(
              r.retried,
              ACME,
              (cx, plan) -> {
                DocumentLink k = r.links.create(cx, invoice(), "invoice:1");
                made.add(k);
                var p = k.addTo(plan);
                if (attempt.incrementAndGet() == 1) {
                  // a statement that fails as a serialization failure would: the attempt is discarded
                  p =
                      p.andStep(
                          ModuleStep.statement(
                              cx,
                              tx -> {
                                try (var st = tx.connection().createStatement()) {
                                  st.execute("DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40001'; END $$");
                                }
                              }));
                }
                return p;
              },
              io.logres.seroni.usecase.ConflictPolicy.retry(3, Duration.ofMillis(1)));
      assertThat(result).isInstanceOf(UseCaseResult.Committed.class);
      assertThat(made).hasSize(2);
      assertThat(made.get(0).id()).isNotEqualTo(made.get(1).id());
      assertThat(made.get(0).url()).isNotEqualTo(made.get(1).url());
      assertThat(DocumentLinksTesting.isRefused(r.visit(made.get(0).url()))).as("the discarded attempt's link").isTrue();
      assertThat(r.visit(made.get(1).url()).status()).as("the committed link").isEqualTo(303);
      assertThat(logs.lines("document link created")).as("lines for one committed link").hasSize(1);
    }
  }

  @Test
  void anApplicationsPageIsTheOneAnswerForItsLanguage() throws Exception {
    List<Locale> seen = new CopyOnWriteArrayList<>();
    byte[] afrikaans = "<p>Hierdie skakel is nie geldig nie.</p>".getBytes(StandardCharsets.UTF_8);
    Rig.Options o = new Rig.Options();
    o.page =
        locale -> {
          seen.add(locale);
          return locale.getLanguage().equals("af") ? afrikaans : null; // null: the framework's page
        };
    try (Rig r = Rig.start(o, dir)) {
      DocumentLink k = r.link(ACME, invoice(), "invoice:1", LinkOptions.expiresIn(Duration.ofHours(1)));
      r.clock.advance(Duration.ofHours(1));
      TestResponse af = DocumentLinksTesting.visit(r.client, Method.GET, k.url(), Map.of("Accept-Language", "af-ZA,en;q=0.8"));
      assertThat(DocumentLinksTesting.isRefusedWith(af, afrikaans)).as("the Afrikaans page: " + af.body()).isTrue();
      TestResponse en = DocumentLinksTesting.visit(r.client, Method.GET, k.url(), Map.of("Accept-Language", "en"));
      assertThat(DocumentLinksTesting.isRefused(en)).as("the default page").isTrue();
      TestResponse none = r.visit(k.url());
      assertThat(DocumentLinksTesting.isRefused(none)).as("no language").isTrue();
      assertThat(seen).containsExactly(Locale.forLanguageTag("af-ZA"), Locale.ENGLISH, Locale.ROOT);
    }
  }
}
