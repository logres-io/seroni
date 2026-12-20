package io.logres.seroni.ui;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.http.Method;
import io.logres.seroni.http.ResponseCompression;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.zip.GZIPInputStream;
import org.junit.jupiter.api.Test;

/**
 * The assets handler's opt-in compression (contract server-rendered-ui.md section 12), case by case
 * against Go's {@code go/ui/assets/compression_test.go} and the assets test of {@code
 * go/ui/compress/compress_test.go}. gzip only: Go's Brotli rows read as identity or as gzip here.
 */
class UiAssetsCompressionTest {

  private static byte[] gunzip(byte[] body) throws IOException {
    try (GZIPInputStream in = new GZIPInputStream(new ByteArrayInputStream(body))) {
      return in.readAllBytes();
    }
  }

  private static TestClient client(UiAssets assets, boolean underMiddleware) {
    Routes routes = new Routes();
    if (underMiddleware) {
      routes.use(ResponseCompression.middleware());
    }
    assets.register(routes);
    return TestClient.of(routes);
  }

  /** Go: TestCompressedAnswers, alone and under the middleware. */
  @Test
  void compressedAnswersAloneAndUnderTheMiddleware() throws Exception {
    UiAssets a = UiAssets.load().withCompression();
    for (boolean wrapped : new boolean[] {false, true}) {
      TestClient c = client(a, wrapped);
      String url = a.url("kit.css");
      byte[] file = a.content("kit.css");
      TestResponse plain = c.get(url).send();
      String plainTag = plain.header("ETag");
      String gzTag = ResponseCompression.variantTag(plainTag);
      assertThat(plain.status()).isEqualTo(200);
      assertThat(plain.header("Content-Encoding")).isNull();
      assertThat(plain.headerValues("Vary")).containsExactly("Accept-Encoding");
      assertThat(plain.bytes()).isEqualTo(file);

      TestResponse gz = c.get(url).header("Accept-Encoding", "gzip").send();
      assertThat(gz.status()).isEqualTo(200);
      assertThat(gz.header("Content-Encoding")).isEqualTo("gzip");
      assertThat(gz.header("ETag")).isEqualTo(gzTag).isEqualTo(plainTag.substring(0, plainTag.length() - 1) + "-gz\"");
      assertThat(gz.headerValues("Vary")).as("Vary once, wrapped=%s", wrapped).containsExactly("Accept-Encoding");
      assertThat(gz.header("Content-Type")).isEqualTo("text/css; charset=utf-8");
      assertThat(gz.header("Cache-Control")).isEqualTo("public, max-age=31536000, immutable");
      assertThat(gz.header("Content-Length")).isEqualTo(Integer.toString(gz.bytes().length));
      assertThat(gz.bytes().length).isLessThan(file.length);
      assertThat(gunzip(gz.bytes())).isEqualTo(file);

      // its own tag, weak or in a list: 304 with the variant's tag and Vary, no body, no encoding
      for (String inm : new String[] {gzTag, "\"zzz\", W/" + gzTag}) {
        TestResponse nm = c.get(url).header("Accept-Encoding", "gzip").header("If-None-Match", inm).send();
        assertThat(nm.status()).as(inm).isEqualTo(304);
        assertThat(nm.header("ETag")).isEqualTo(gzTag);
        assertThat(nm.headerValues("Vary")).containsExactly("Accept-Encoding");
        assertThat(nm.bytes()).isEmpty();
        assertThat(nm.header("Content-Encoding")).isNull();
      }
      // the plain tag (a client that stored the uncompressed body): 304 with the plain tag
      TestResponse byPlain = c.get(url).header("Accept-Encoding", "gzip").header("If-None-Match", plainTag).send();
      assertThat(byPlain.status()).isEqualTo(304);
      assertThat(byPlain.header("ETag")).isEqualTo(plainTag);
      // HEAD: the GET's headers, no body
      TestResponse head = c.request(Method.HEAD, url).header("Accept-Encoding", "gzip").send();
      assertThat(head.status()).isEqualTo(200);
      assertThat(head.bytes()).isEmpty();
      assertThat(head.header("Content-Encoding")).isEqualTo("gzip");
      assertThat(head.header("ETag")).isEqualTo(gzTag);
      assertThat(head.header("Content-Length")).isEqualTo(gz.header("Content-Length"));

      // a variant tag on an identity request matches nothing (br was Go's other coding: not available here)
      TestResponse noCoding = c.get(url).header("If-None-Match", gzTag).send();
      assertThat(noCoding.status()).isEqualTo(200);
      assertThat(noCoding.header("Content-Encoding")).isNull();
      for (String refused : new String[] {"gzip;q=0, br;q=0", "br"}) {
        TestResponse identity = c.get(url).header("Accept-Encoding", refused).header("If-None-Match", plainTag).send();
        assertThat(identity.status()).as(refused).isEqualTo(304);
        assertThat(identity.header("ETag")).isEqualTo(plainTag);
      }
      assertThat(c.get(url).header("Accept-Encoding", "br").send().header("Content-Encoding")).isNull();
      assertThat(c.get(url).header("Accept-Encoding", "gzip").header("If-None-Match", "*").send().status()).isEqualTo(304);
      assertThat(c.get(url).header("Accept-Encoding", "gzip").header("If-None-Match", "\"other-gz\"").send().status()).isEqualTo(200);

      // the sprite and the scripts are compressed; a licence notice (text/plain) is not and does not vary
      for (String name : new String[] {"lucide-sprite.svg", "datastar.js", "fc-diagram.js", "fc-push.js"}) {
        TestResponse r = c.get(a.url(name)).header("Accept-Encoding", "gzip").send();
        assertThat(r.header("Content-Encoding")).as(name).isEqualTo("gzip");
        assertThat(gunzip(r.bytes())).as(name).isEqualTo(a.content(name));
        assertThat(r.header("ETag")).as(name).endsWith("-gz\"");
      }
      TestResponse licence = c.get(a.url("LICENSE-datastar.md")).header("Accept-Encoding", "gzip").send();
      assertThat(licence.header("Content-Encoding")).isNull();
      assertThat(licence.header("Vary")).isNull();
      assertThat(licence.bytes()).isEqualTo(a.content("LICENSE-datastar.md"));
    }
  }

  /** Go: TestNoCompressionByDefault. */
  @Test
  void nothingIsCompressedAndNothingVariesByDefault() {
    UiAssets a = UiAssets.load();
    TestClient c = client(a, false);
    TestResponse plain = c.get(a.url("kit.css")).send();
    TestResponse r = c.get(a.url("kit.css")).header("Accept-Encoding", "gzip, br").send();
    assertThat(r.header("Content-Encoding")).isNull();
    assertThat(r.header("Vary")).isNull();
    assertThat(r.header("ETag")).isEqualTo(plain.header("ETag"));
    for (String name : a.names()) {
      assertThat(a.gzipMade(name)).as(name).isFalse();
    }
    // the middleware alone leaves the answers of a default instance as the handler made them, plus Vary
    TestResponse wrapped = client(a, true).get(a.url("kit.css")).header("Accept-Encoding", "gzip").send();
    assertThat(wrapped.header("Content-Encoding")).isEqualTo("gzip"); // that is the middleware's job
    assertThat(wrapped.header("ETag")).isEqualTo(ResponseCompression.variantTag(plain.header("ETag")));
  }

  /** Go: TestEachVariantIsCompressedOnceAndKept. */
  @Test
  void eachVariantIsMadeByTheFirstRequestAndKept() {
    UiAssets a = UiAssets.load().withCompression();
    assertThat(a.gzipMade("datastar.js")).as("nothing is compressed at load").isFalse();
    TestClient c = client(a, false);
    TestResponse first = c.get(a.url("datastar.js")).header("Accept-Encoding", "gzip").send();
    assertThat(a.gzipMade("datastar.js")).isTrue();
    assertThat(a.gzipMade("fc-diagram.js")).as("a file nobody asked for is never compressed").isFalse();
    byte[] kept = a.gzipBody("datastar.js");
    assertThat(kept).isEqualTo(first.bytes());
    c.get(a.url("datastar.js")).header("Accept-Encoding", "gzip").send();
    assertThat(a.gzipBody("datastar.js")).as("the second request used the kept bytes").isSameAs(kept);
    // an identity request makes none
    c.get(a.url("fc-diagram.js")).send();
    assertThat(a.gzipMade("fc-diagram.js")).isFalse();
  }

  /** Go: TestConcurrentFirstRequests. */
  @Test
  void concurrentFirstRequestsShareOneCompression() throws Exception {
    UiAssets a = UiAssets.load().withCompression();
    TestClient c = client(a, false);
    byte[] want = a.content("fc-diagram.js");
    ExecutorService pool = Executors.newFixedThreadPool(8);
    try {
      List<Future<byte[]>> results =
          java.util.stream.IntStream.range(0, 16)
              .<Future<byte[]>>mapToObj(i -> pool.submit(() -> gunzip(c.get(a.url("fc-diagram.js")).header("Accept-Encoding", "gzip").send().bytes())))
              .toList();
      for (Future<byte[]> f : results) {
        assertThat(f.get()).isEqualTo(want);
      }
    } finally {
      pool.shutdownNow();
    }
    byte[] kept = a.gzipBody("fc-diagram.js");
    assertThat(a.gzipBody("fc-diagram.js")).isSameAs(kept);
  }

  /** Go: TestCompressionOnlyWhenItHelpsAndForCompressibleTypes. */
  @Test
  void aBodyThatIsNotSmallerIsNotUsedAndOtherTypesAreNeverCompressed() {
    UiAssets a =
        UiAssets.load()
            .withFile("tiny.css", "a".getBytes(StandardCharsets.UTF_8))
            .withFile("logo.png", "x".repeat(4096).getBytes(StandardCharsets.UTF_8))
            .withCompression();
    TestClient c = client(a, false);
    TestResponse tiny = c.get(a.url("tiny.css")).header("Accept-Encoding", "gzip").send();
    assertThat(tiny.header("Content-Encoding")).isNull();
    assertThat(tiny.header("ETag")).doesNotContain("-gz");
    assertThat(tiny.body()).isEqualTo("a");
    assertThat(tiny.headerValues("Vary")).containsExactly("Accept-Encoding");
    TestResponse logo = c.get(a.url("logo.png")).header("Accept-Encoding", "gzip").send();
    assertThat(logo.header("Content-Encoding")).isNull();
    assertThat(logo.header("Vary")).isNull();
    assertThat(a.gzipBody("logo.png")).isNull();
  }
}
