package io.logres.seroni.doclinks;

import static io.logres.seroni.doclinks.Rig.ACME;
import static io.logres.seroni.doclinks.Rig.BASE_URL;
import static io.logres.seroni.doclinks.Rig.INVOICE_KEY;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.config.Setting;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.partitions.Table;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Start-up and the module's declarations, as the Go build's {@code module_test.go}. */
class ModuleTest {

  @TempDir Path dir;

  @Test
  void startUpReportsEveryProblemAtOnce() throws Exception {
    Rig.Options o =
        new Rig.Options().env("DOCUMENT_LINKS_PUBLIC_BASE_URL", "ftp://files.example.test").env("DOCUMENT_LINKS_PATH", "/links/");
    o.module = b -> b.clientPrefix(c -> "clients/" + c.value());
    o.noTable = true;
    o.noLimit = true;
    String got = String.join("\n", Rig.refused(o, dir));
    for (String want :
        List.of(
            "document-links.public-base-url",
            "must be an https URL",
            "document-links.path",
            "no rate limit",
            "fw_document_links is not registered with the partition manager",
            "must answer a prefix that ends with /")) {
      assertThat(got).as(want).contains(want);
    }
  }

  @Test
  void startUpNeedsAPublicBaseUrl() throws Exception {
    String none = String.join("\n", Rig.refused(new Rig.Options().env("DOCUMENT_LINKS_PUBLIC_BASE_URL", ""), dir.resolve("a")));
    assertThat(none).contains("no public base URL");
    String query =
        String.join("\n", Rig.refused(new Rig.Options().env("DOCUMENT_LINKS_PUBLIC_BASE_URL", "https://app.example.test/?x=1"), dir.resolve("b")));
    assertThat(query).contains("without user, query or fragment");
    String key =
        "k1:"
            + java.util.Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString("k".repeat(32).getBytes(java.nio.charset.StandardCharsets.UTF_8));
    String http =
        String.join(
            "\n",
            Rig.refused(
                new Rig.Options()
                    .env("DOCUMENT_LINKS_PUBLIC_BASE_URL", "http://app.example.test")
                    .env("APP_ENV", "production")
                    .env("OBJECT_STORES_SIGNED_URLS_KEY", key),
                dir.resolve("c")));
    assertThat(http).contains("must be https");
  }

  @Test
  void theAuthBaseUrlIsTheFallback() throws Exception {
    // the auth module declares auth.public-base-url; a stand-in declares it here
    Rig.Options o = new Rig.Options().env("DOCUMENT_LINKS_PUBLIC_BASE_URL", "").env("AUTH_PUBLIC_BASE_URL", "https://auth.example.test/");
    o.extraDeclare.add(
        fw -> {
          Declarer auth = fw.module("auth");
          auth.claimComponent("auth");
          auth.declare(Setting.string("auth.public-base-url").describedAs("Where the application is reached."));
        });
    try (Rig r = Rig.start(o, dir)) {
      r.put(INVOICE_KEY, "x");
      assertThat(r.links.create(ACME, Document.of("invoices", INVOICE_KEY), "r").url()).startsWith("https://auth.example.test/document-links/dl_");
    }
  }

  @Test
  void aPathAndAClientPrefixOfTheApplicationsOwn() throws Exception {
    Rig.Options o = new Rig.Options().env("DOCUMENT_LINKS_PATH", "/d").env("DOCUMENT_LINKS_PUBLIC_BASE_URL", BASE_URL + "/");
    o.module = b -> b.clientPrefix(c -> "tenants/" + c.value() + "/docs/");
    try (Rig r = Rig.start(o, dir)) {
      assertThatThrownBy(() -> r.links.create(ACME, Document.of("invoices", INVOICE_KEY), "r"))
          .as("a key under the default prefix")
          .isInstanceOf(InvalidDocumentLinkException.class);
      r.put("tenants/acme/docs/a.pdf", "x");
      DocumentLink k = r.link(ACME, Document.of("invoices", "tenants/acme/docs/a.pdf"), "r");
      assertThat(k.url()).startsWith(BASE_URL + "/d/dl_");
      assertThat(r.visit(k.url()).status()).isEqualTo(303);
    }
  }

  @Test
  void theTableDeclaration() {
    Table t = DocumentLinks.table();
    assertThat(t.name()).isEqualTo("fw_document_links");
    assertThat(t.ahead()).isEqualTo(4);
    assertThat(DocumentLinks.RETENTION).isEqualTo(Duration.ofDays(105));
    assertThat(DocumentLinks.MAX_EXPIRY.plusDays(15)).as("the longest expiry and 15 days").isEqualTo(DocumentLinks.RETENTION);
    assertThat(DocumentLinks.defaultClientPrefix(new ClientId("c1"))).isEqualTo("clients/c1/");
  }

  @Test
  void theMigrationIsGosByteForByte() throws Exception {
    Path go = Path.of("..", "..", "go", "doclinks", "migrations", "V0001__create_document_links.sql");
    Path java = Path.of("src", "main", "resources", "db", "migration", "document-links", "V0001__create_document_links.sql");
    assertThat(Files.readAllBytes(java)).isEqualTo(Files.readAllBytes(go));
  }
}
