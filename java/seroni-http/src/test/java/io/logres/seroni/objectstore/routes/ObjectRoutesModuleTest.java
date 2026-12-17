package io.logres.seroni.objectstore.routes;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.config.Setting;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.objectstore.ObjectStore;
import io.logres.seroni.objectstore.ObjectStoreCapabilities;
import io.logres.seroni.objectstore.ObjectStoreFactories;
import io.logres.seroni.objectstore.ObjectStoreUnsupportedException;
import io.logres.seroni.objectstore.Part;
import io.logres.seroni.objectstore.PartUrlOptions;
import io.logres.seroni.objectstore.ReadUrlOptions;
import io.logres.seroni.objectstore.SignedUrl;
import io.logres.seroni.objectstore.Upload;
import io.logres.seroni.objectstore.UploadResult;
import io.logres.seroni.objectstore.WriteUrlOptions;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** What the signed routes answer (object-stores contract sections 13.3 to 13.5). */
class ObjectRoutesModuleTest {

  /** Test keys: the bytes 0 to 31 and 32 to 63, as in the contract's worked example. */
  private static final String KEY_A = "a:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

  private static final String KEY_B = "b:ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8";

  private static final HttpClient HTTP = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build();

  @TempDir Path config;
  @TempDir Path folder;

  /** A clock the test moves. */
  static final class Clock implements InstantSource {
    final AtomicReference<Instant> now = new AtomicReference<>(Instant.parse("2026-12-03T10:00:00Z"));

    @Override
    public Instant instant() {
      return now.get();
    }
  }

  private static HttpResponse<byte[]> send(Running<RoutedStores.Services> app, String method, String url, HttpRequest.BodyPublisher body, String... headers) {
    HttpRequest.Builder b = HttpRequest.newBuilder(URI.create(RoutedStores.local(app, url))).method(method, body);
    for (int i = 0; i < headers.length; i += 2) {
      b.header(headers[i], headers[i + 1]);
    }
    try {
      return HTTP.send(b.build(), HttpResponse.BodyHandlers.ofByteArray());
    } catch (IOException e) {
      throw new IllegalStateException(e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new IllegalStateException(e);
    }
  }

  private static HttpResponse<byte[]> get(Running<RoutedStores.Services> app, String url, String... headers) {
    return send(app, "GET", url, HttpRequest.BodyPublishers.noBody(), headers);
  }

  private static String text(HttpResponse<byte[]> r) {
    return new String(r.body(), StandardCharsets.UTF_8);
  }

  private Running<RoutedStores.Services> memory(Map<String, String> env) {
    return RoutedStores.start(config, "mem", ObjectStoreFactories.memory().withMaxStreamBytes(1024), env);
  }

  @Test
  void aReadAnswersTheBytesWithTheProtectiveHeadersAndHeadWithoutThem() {
    try (var app = memory(RoutedStores.env())) {
      ObjectStore s = app.services().stores().get("mem");
      s.put("pages/x.html", "<script>alert(1)</script>".getBytes(StandardCharsets.UTF_8), "text/html");
      SignedUrl u = ObjectStoreCapabilities.readUrl(s, "pages/x.html", ReadUrlOptions.defaults());
      assertThat(u.url()).startsWith(RoutedStores.PUBLIC + "/object-stores/mem?v=1&key=pages%2Fx.html&exp=");
      HttpResponse<byte[]> r = get(app, u.url(), "Range", "bytes=0-1");
      assertThat(r.statusCode()).isEqualTo(200);
      assertThat(text(r)).isEqualTo("<script>alert(1)</script>"); // Range is not honoured
      assertThat(r.headers().firstValue("Content-Type")).contains("text/html");
      assertThat(r.headers().firstValue("Content-Length")).contains("25");
      assertThat(r.headers().firstValue("X-Content-Type-Options")).contains("nosniff");
      assertThat(r.headers().firstValue("Content-Security-Policy")).contains("sandbox; default-src 'none'");
      assertThat(r.headers().firstValue("Cache-Control")).contains("private, no-store");
      assertThat(r.headers().firstValue("Content-Disposition")).isEmpty();
      HttpResponse<byte[]> head = send(app, "HEAD", u.url(), HttpRequest.BodyPublishers.noBody());
      assertThat(head.statusCode()).isEqualTo(200);
      assertThat(head.body()).isEmpty();
      assertThat(head.headers().firstValue("Content-Length")).contains("25");
      assertThat(head.headers().firstValue("Content-Type")).contains("text/html");
    }
  }

  @Test
  void aChangedOrExpiredUrlIsRefusedWithoutSayingWhichPartIsWrong() {
    Clock clock = new Clock();
    try (var app = RoutedStores.start(config, "mem", ObjectStoreFactories.memory(), RoutedStores.env(), clock)) {
      ObjectStore s = app.services().stores().get("mem");
      s.put("k", new byte[] {1});
      SignedUrl u = ObjectStoreCapabilities.readUrl(s, "k", ReadUrlOptions.defaults());
      // parameters the contract does not name are ignored
      assertThat(get(app, u.url() + "&utm_source=mail").statusCode()).isEqualTo(200);
      for (String bad :
          new String[] {
            u.url().replace("&sig=", "&sig=A"), // another signature
            u.url() + "&key=k", // a parameter twice
            u.url().replace("v=1", "v=2"),
            u.url().replace("&kid=process", "&kid=other"),
            u.url().replace("/mem?", "/other?"),
            u.url() + "&len=1", // the shape of a write on a GET
          }) {
        HttpResponse<byte[]> r = get(app, bad);
        assertThat(r.statusCode()).as(bad).isEqualTo(403);
        assertThat(text(r)).contains(ObjectRoutes.CODE_INVALID).doesNotContain("signature").doesNotContain("kid");
      }
      clock.now.set(clock.now.get().plus(Duration.ofMinutes(15)));
      HttpResponse<byte[]> expired = get(app, u.url());
      assertThat(expired.statusCode()).isEqualTo(403);
      assertThat(text(expired)).contains(ObjectRoutes.CODE_EXPIRED);
      // only a URL the application signed is told it has expired
      assertThat(text(get(app, u.url().replace("&sig=", "&sig=A")))).contains(ObjectRoutes.CODE_INVALID);
    }
  }

  @Test
  void aWriteNeedsTheSignedLengthAndTypeAndTheRouteLimitIsTheStreamLimit() {
    try (var app = memory(RoutedStores.env())) {
      ObjectStore s = app.services().stores().get("mem");
      SignedUrl u = ObjectStoreCapabilities.writeUrl(s, "up/a.txt", WriteUrlOptions.of("text/plain; charset=utf-8", 5));
      byte[] five = "hello".getBytes(StandardCharsets.UTF_8);
      HttpResponse<byte[]> chunked =
          send(app, "PUT", u.url(), HttpRequest.BodyPublishers.ofInputStream(() -> new ByteArrayInputStream(five)), "Content-Type", "text/plain; charset=utf-8");
      assertThat(chunked.statusCode()).isEqualTo(411);
      assertThat(text(chunked)).contains("LENGTH_REQUIRED");
      HttpResponse<byte[]> shorter =
          send(app, "PUT", u.url(), HttpRequest.BodyPublishers.ofByteArray("hell".getBytes(StandardCharsets.UTF_8)), "Content-Type", "text/plain; charset=utf-8");
      assertThat(shorter.statusCode()).isEqualTo(400);
      assertThat(send(app, "PUT", u.url(), HttpRequest.BodyPublishers.ofByteArray(five), "Content-Type", "text/plain").statusCode()).isEqualTo(400);
      assertThat(send(app, "PUT", u.url(), HttpRequest.BodyPublishers.ofByteArray(new byte[1025]), "Content-Type", "text/plain; charset=utf-8").statusCode())
          .isEqualTo(413);
      assertThat(s.get("up/a.txt")).isEmpty();
      // surrounding white space in the type is trimmed
      HttpResponse<byte[]> ok =
          send(app, "PUT", u.url(), HttpRequest.BodyPublishers.ofByteArray(five), "Content-Type", "text/plain; charset=utf-8 ");
      assertThat(ok.statusCode()).isEqualTo(200);
      assertThat(s.read("up/a.txt").orElseThrow().contentType()).isEqualTo("text/plain; charset=utf-8");
    }
  }

  @Test
  void aPartAnswersItsTagAndAPartOfAnUnknownUploadIs404() {
    try (var app = memory(RoutedStores.env())) {
      ObjectStore s = app.services().stores().get("mem");
      Upload up = ObjectStoreCapabilities.startUpload(s, "big.bin", null);
      SignedUrl u = ((UploadResult.Done<SignedUrl>) ObjectStoreCapabilities.partUrl(s, up, 1, PartUrlOptions.of(3))).value();
      assertThat(u.headers()).isEmpty();
      HttpResponse<byte[]> r = send(app, "PUT", u.url(), HttpRequest.BodyPublishers.ofByteArray(new byte[] {1, 2, 3}));
      assertThat(r.statusCode()).isEqualTo(200);
      String tag = r.headers().firstValue("ETag").orElseThrow();
      assertThat(tag).startsWith("\"").endsWith("\"");
      assertThat(ObjectStoreCapabilities.completeUpload(s, up, java.util.List.of(new Part(1, tag)))).isEqualTo(new UploadResult.Done<>(3L));
      HttpResponse<byte[]> gone = send(app, "PUT", u.url(), HttpRequest.BodyPublishers.ofByteArray(new byte[] {1, 2, 3}));
      assertThat(gone.statusCode()).isEqualTo(404);
    }
  }

  @Test
  void aConfiguredKeyIsSharedAndRotatedByPuttingTheNewOneFirst() {
    ObjectStoreFactories.FolderStore files = ObjectStoreFactories.folder(folder);
    String old;
    try (var app = RoutedStores.start(config, "f", files, RoutedStores.env("OBJECT_STORES_SIGNED_URLS_KEY", KEY_A))) {
      ObjectStore s = app.services().stores().get("f");
      s.put("doc", new byte[] {9});
      old = ObjectStoreCapabilities.readUrl(s, "doc", ReadUrlOptions.defaults()).url();
      assertThat(old).contains("&kid=a&");
    }
    try (var app = RoutedStores.start(config, "f", files, RoutedStores.env("OBJECT_STORES_SIGNED_URLS_KEY", KEY_B + "," + KEY_A))) {
      assertThat(get(app, old).statusCode()).as("a URL signed with the previous key").isEqualTo(200);
      String fresh = ObjectStoreCapabilities.readUrl(app.services().stores().get("f"), "doc", ReadUrlOptions.defaults()).url();
      assertThat(fresh).contains("&kid=b&");
    }
    try (var app = RoutedStores.start(config, "f", files, RoutedStores.env("OBJECT_STORES_SIGNED_URLS_KEY", KEY_B))) {
      assertThat(get(app, old).statusCode()).as("the previous key removed").isEqualTo(403);
    }
  }

  @Test
  void withoutAPublicBaseUrlTheDriversAnswerUnsupportedAndAuthsIsTheDefault() {
    try (var app = memory(RoutedStores.env("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", null))) {
      ObjectStore s = app.services().stores().get("mem");
      assertThatThrownBy(() -> ObjectStoreCapabilities.readUrl(s, "k", ReadUrlOptions.defaults()))
          .isInstanceOf(ObjectStoreUnsupportedException.class)
          .hasMessageContaining("object-stores.signed-urls.public-base-url");
    }
    // a stand-in for the auth module's setting
    Map<String, String> env =
        RoutedStores.env("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", null, "AUTH_PUBLIC_BASE_URL", "https://app.example.test/");
    try (var app =
        RoutedStores.start(
            config,
            "mem",
            ObjectStoreFactories.memory(),
            env,
            fw -> fw.module("auth-stand-in").declare(Setting.string("auth.public-base-url").describedAs("test")))) {
      String url = ObjectStoreCapabilities.readUrl(app.services().stores().get("mem"), "k", ReadUrlOptions.defaults()).url();
      assertThat(url).startsWith("https://app.example.test/object-stores/mem?v=1&");
    }
  }

  @Test
  void theRandomKeyIsRefusedOutsideLocalAndTestAndTheSettingsAreChecked() {
    Throwable t =
        catchThrowable(
            () ->
                memory(RoutedStores.env("APP_ENV", "prod", "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", "https://app.example.test")).close());
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("object-stores.signed-urls.key").contains("required");
    try (var app =
        memory(
            RoutedStores.env(
                "APP_ENV", "prod", "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", "https://app.example.test", "OBJECT_STORES_SIGNED_URLS_KEY", KEY_A))) {
      assertThat(app.services().stores().signedPath()).isEqualTo("/object-stores");
    }
    // without a public base URL a process that is not local may keep its own key: it signs nothing
    try (var app = memory(RoutedStores.env("APP_ENV", "prod", "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", null))) {
      assertThat(app.services().stores().get("mem")).isNotNull();
    }
    for (String[] bad :
        new String[][] {
          {"APP_ENV", "prod", "OBJECT_STORES_SIGNED_URLS_KEY", KEY_A}, // http outside local and test
          {"OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", "https://app.example.test/?x=1"},
          {"OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", "ftp://app.example.test"},
          {"OBJECT_STORES_SIGNED_URLS_PATH", "/objects/"},
          {"OBJECT_STORES_SIGNED_URLS_PATH", "objects"},
          {"OBJECT_STORES_SIGNED_URLS_KEY", "a:short"},
          {"OBJECT_STORES_SIGNED_URLS_KEY", KEY_A + "," + KEY_B + "," + KEY_A.replace("a:", "c:")},
          {"OBJECT_STORES_UPLOADS_MAX_AGE", "30m"},
        }) {
      Throwable e = catchThrowable(() -> memory(RoutedStores.env(bad)).close());
      assertThat(e).as(String.join(" ", bad)).isInstanceOf(StartupException.class);
      assertThat(e.getMessage()).as(String.join(" ", bad)).doesNotContain("AAECAwQF");
    }
  }

  @Test
  void anotherPathServesTheRoutesThere() {
    try (var app = memory(RoutedStores.env("OBJECT_STORES_SIGNED_URLS_PATH", "/files/signed"))) {
      ObjectStore s = app.services().stores().get("mem");
      s.put("k", new byte[] {4});
      SignedUrl u = ObjectStoreCapabilities.readUrl(s, "k", ReadUrlOptions.defaults());
      assertThat(u.url()).startsWith(RoutedStores.PUBLIC + "/files/signed/mem?");
      assertThat(get(app, u.url()).body()).containsExactly(4);
    }
  }

  @Test
  void aStoreWhoseUrlsAreNotRoutesIsNeverServed() {
    ObjectStore plain =
        new ObjectStore() {
          @Override
          public String name() {
            return "plain";
          }

          @Override
          public void put(String key, byte[] content) {}

          @Override
          public Optional<byte[]> get(String key) {
            return Optional.of(new byte[] {1});
          }

          @Override
          public void delete(String key) {}
        };
    try (var app = RoutedStores.start(config, "plain", (n, b) -> plain, RoutedStores.env())) {
      HttpResponse<byte[]> r = get(app, RoutedStores.PUBLIC + "/object-stores/plain?v=1&key=k&exp=9999999999&kid=process&sig=AAAA");
      assertThat(r.statusCode()).isEqualTo(403);
      assertThat(app.services().stores().maxSignedBody()).isZero();
      assertThatThrownBy(() -> ObjectStoreCapabilities.readUrl(plain, "k", ReadUrlOptions.defaults())).isInstanceOf(ObjectStoreUnsupportedException.class);
    }
  }
}
