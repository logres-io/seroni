package io.logres.seroni.http;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.PipedInputStream;
import java.io.PipedOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.zip.GZIPInputStream;
import org.junit.jupiter.api.Test;

/**
 * Response compression (contract server-rendered-ui.md section 12), case by case against Go's
 * {@code go/ui/compress/compress_test.go}. Java offers gzip only: {@code br} is not a coding it
 * has, so Go's Brotli rows read as identity here.
 */
class ResponseCompressionTest {

  private static final String PAGE = "<!doctype html><title>x</title><tr><td>row</td></tr>";

  private static byte[] gunzip(byte[] body) throws IOException {
    try (GZIPInputStream in = new GZIPInputStream(new ByteArrayInputStream(body))) {
      return in.readAllBytes(); // a missing trailer is an EOFException: the stream must be complete
    }
  }

  private static TestClient client(Handler handler) {
    Routes routes = new Routes();
    routes.use(ResponseCompression.middleware());
    routes.get("/ui/x", handler);
    return TestClient.of(routes);
  }

  private static Response htmlPage() {
    return Response.html(200, PAGE.repeat(200)).header("Content-Length", "999"); // a stale length must not survive
  }

  /** Go: TestNegotiate. Brotli rows: br is not available, so only gzip can win. */
  @Test
  void negotiateChoosesGzipByQValueAndNeverBrotli() {
    Map<String, String> table = new LinkedHashMap<>();
    table.put("", "");
    table.put("identity", "");
    table.put("gzip", "gzip");
    table.put("GZIP", "gzip");
    table.put("x-gzip", "gzip");
    table.put("br", ""); // Go: br
    table.put("gzip, deflate, br, zstd", "gzip"); // Chrome; Go: br
    table.put("gzip, deflate, br", "gzip");
    table.put("br;q=0, gzip", "gzip");
    table.put("gzip;q=0", "");
    table.put("gzip; q=0.000", "");
    table.put("br;q=0.5, gzip;q=0.8", "gzip");
    table.put("br;q=0.8, gzip;q=0.8", "gzip"); // Go: br on a tie
    table.put("*", "gzip"); // Go: br
    table.put("*;q=0", "");
    table.put("br;q=0, *", "gzip");
    table.put("deflate, zstd", "");
    table.put("gzip;q=nonsense, br;q=0.1", ""); // the bad entry is skipped; Go: br
    table.put(" br ; q=1 ,gzip;q=0.9 ", "gzip");
    table.put("gzip;q=1, br;q=0, *;q=0.5 ", "gzip");
    table.put("br;q=1, gzip;q=0", ""); // br is wanted most but is not there, and gzip is refused
    table.forEach((in, want) -> assertThat(ResponseCompression.negotiate(in)).as("negotiate(%s)", in).isEqualTo(want));
    assertThat(ResponseCompression.negotiate(null)).isEmpty();
  }

  /** Go: TestHandlerCompressesPages. */
  @Test
  void aPageIsCompressedWithTheStaleLengthDroppedAndVaryAlwaysSet() throws Exception {
    TestClient c = client(r -> htmlPage());
    String want = PAGE.repeat(200);
    TestResponse r = c.get("/ui/x").header("Accept-Encoding", "gzip").send();
    assertThat(r.header("Content-Encoding")).isEqualTo("gzip");
    assertThat(r.headerValues("Vary")).containsExactly("Accept-Encoding");
    assertThat(r.header("Content-Length")).isNull();
    assertThat(r.bytes().length).isLessThan(want.length() / 10);
    assertThat(new String(gunzip(r.bytes()), StandardCharsets.UTF_8)).isEqualTo(want);
    // no acceptable coding: plain, but the answer still varies; br alone is the same
    for (String refusal : new String[] {"gzip;q=0", "br", ""}) {
      TestResponse plain = c.get("/ui/x").header("Accept-Encoding", refusal).send();
      assertThat(plain.header("Content-Encoding")).as(refusal).isNull();
      assertThat(plain.headerValues("Vary")).as(refusal).containsExactly("Accept-Encoding");
      assertThat(plain.body()).as(refusal).isEqualTo(want);
    }
    // HEAD carries the headers of the GET answer
    TestResponse head = c.request(Method.HEAD, "/ui/x").header("Accept-Encoding", "gzip").send();
    assertThat(head.status()).isEqualTo(200);
    assertThat(head.header("Content-Encoding")).isEqualTo("gzip");
    assertThat(head.headerValues("Vary")).containsExactly("Accept-Encoding");
    assertThat(head.bytes()).isEmpty();
  }

  /** Go: TestHandlerLeavesOtherResponsesAlone. */
  @Test
  void otherAnswersAreLeftAlone() {
    Map<String, Handler> cases = new LinkedHashMap<>();
    cases.put("zip download", r -> Response.bytes(200, "application/zip", new byte[] {'P', 'K', 3, 4}));
    cases.put("plain text (a guard's bare refusal)", r -> Response.text(403, "refused\n"));
    cases.put(
        "already encoded",
        r -> Response.bytes(200, "text/html", new byte[] {0x1f, (byte) 0x8b, 'p', 'r', 'e'}).header("Content-Encoding", "gzip"));
    cases.forEach(
        (name, h) -> {
          TestResponse plain = client(h).get("/ui/x").send();
          TestResponse rec = client(h).get("/ui/x").header("Accept-Encoding", "br, gzip").send();
          assertThat(rec.bytes()).as(name).isEqualTo(plain.bytes());
          assertThat(rec.header("Content-Encoding")).as(name).isEqualTo(plain.header("Content-Encoding"));
          assertThat(rec.headerValues("Vary")).as(name).isEqualTo(plain.headerValues("Vary"));
        });
    // a 304 has no body to encode, an existing Vary is kept, and Accept-Encoding is added to it
    TestResponse nm =
        client(r -> Response.empty(304).header("Content-Type", "text/html").header("Vary", "Cookie"))
            .get("/ui/x")
            .header("Accept-Encoding", "gzip")
            .send();
    assertThat(nm.header("Content-Encoding")).isNull();
    assertThat(nm.headerValues("Vary")).containsExactly("Cookie", "Accept-Encoding");
    // Vary that already says it is not repeated, nor after "*"
    assertThat(client(r -> Response.html(200, "x").header("Vary", "Accept-Encoding")).get("/ui/x").send().headerValues("Vary"))
        .containsExactly("Accept-Encoding");
    assertThat(client(r -> Response.html(200, "x").header("Vary", "*")).get("/ui/x").send().headerValues("Vary")).containsExactly("*");
  }

  /** The five types, and only them. */
  @Test
  void onlyTheFiveContentTypesAreCompressed() {
    for (String type : new String[] {"text/html; charset=utf-8", "text/event-stream", "text/css", "text/javascript; charset=utf-8", "image/svg+xml"}) {
      TestResponse r = client(x -> Response.bytes(200, type, PAGE.repeat(50).getBytes(StandardCharsets.UTF_8))).get("/ui/x").header("Accept-Encoding", "gzip").send();
      assertThat(r.header("Content-Encoding")).as(type).isEqualTo("gzip");
    }
    for (String type : new String[] {"application/json", "image/png", "text/plain; charset=utf-8", "application/javascript"}) {
      TestResponse r = client(x -> Response.bytes(200, type, PAGE.repeat(50).getBytes(StandardCharsets.UTF_8))).get("/ui/x").header("Accept-Encoding", "gzip").send();
      assertThat(r.header("Content-Encoding")).as(type).isNull();
      assertThat(r.header("Vary")).as(type).isNull();
    }
  }

  /** The tag of a compressed answer carries the suffix; Go: TestAssetsGetAnETagPerEncoding... (for a handler's own tag). */
  @Test
  void aCompressedAnswersTagIsSuffixedAndItsOwnTagIsNotModified() {
    TestClient c = client(r -> Response.html(200, PAGE.repeat(100)).header("ETag", "\"abc\""));
    TestResponse plain = c.get("/ui/x").send();
    assertThat(plain.header("ETag")).isEqualTo("\"abc\"");
    TestResponse gz = c.get("/ui/x").header("Accept-Encoding", "gzip").send();
    assertThat(gz.header("ETag")).isEqualTo("\"abc-gz\"");
    for (String inm : new String[] {"\"abc-gz\"", "\"zzz\", W/\"abc-gz\""}) {
      TestResponse nm = c.get("/ui/x").header("Accept-Encoding", "gzip").header("If-None-Match", inm).send();
      assertThat(nm.status()).as(inm).isEqualTo(304);
      assertThat(nm.header("ETag")).isEqualTo("\"abc-gz\"");
      assertThat(nm.headerValues("Vary")).containsExactly("Accept-Encoding");
      assertThat(nm.bytes()).isEmpty();
      assertThat(nm.header("Content-Encoding")).isNull();
    }
    // a variant tag does not match the plain body, nor does it match with no coding negotiated
    assertThat(c.get("/ui/x").header("If-None-Match", "\"abc-gz\"").send().status()).isEqualTo(200);
    assertThat(c.get("/ui/x").header("Accept-Encoding", "gzip;q=0").header("If-None-Match", "\"abc-gz\"").send().status()).isEqualTo(200);
    // an unrelated tag never matches
    assertThat(c.get("/ui/x").header("Accept-Encoding", "gzip").header("If-None-Match", "\"other-gz\"").send().status()).isEqualTo(200);
  }

  /** Go: TestCompressibleVariantTagAndEncode. */
  @Test
  void theHelpersForContentCompressedOnce() throws Exception {
    Map<String, Boolean> types = new LinkedHashMap<>();
    types.put("text/css; charset=utf-8", true);
    types.put("text/javascript; charset=utf-8", true);
    types.put("image/svg+xml", true);
    types.put("TEXT/CSS", true);
    types.put("text/plain; charset=utf-8", false);
    types.put("image/png", false);
    types.put("text/html; charset=utf-8", false);
    types.put("", false);
    types.forEach((t, want) -> assertThat(ResponseCompression.compressible(t)).as(t).isEqualTo(want));
    assertThat(ResponseCompression.compressible(null)).isFalse();
    assertThat(ResponseCompression.variantTag("\"abc\"")).isEqualTo("\"abc-gz\"");
    assertThat(ResponseCompression.variantTag("W/\"abc\"")).isEqualTo("W/\"abc-gz\"");
    assertThat(ResponseCompression.variantTag("abc")).isEqualTo("abc");
    byte[] body = "the kit stylesheet ".repeat(500).getBytes(StandardCharsets.UTF_8);
    byte[] enc = ResponseCompression.gzip(body);
    assertThat(gunzip(enc)).isEqualTo(body);
    assertThat(enc.length).isLessThan(body.length);
  }

  // ---- the stream ------------------------------------------------------------------------------

  /**
   * Reads one event from the decoded stream a byte at a time: a charset decoder asks the inflater
   * for more than has arrived and would hide what a missing flush does.
   */
  private static String readEvent(InputStream in) throws IOException {
    ByteArrayOutputStream b = new ByteArrayOutputStream();
    while (true) {
      int c = in.read();
      if (c < 0) {
        throw new IOException("stream ended inside an event: " + b.toString(StandardCharsets.UTF_8));
      }
      b.write(c);
      String text = b.toString(StandardCharsets.UTF_8);
      if (text.endsWith("\n\n")) {
        String event = text.strip();
        if (!event.isEmpty()) {
          return event;
        }
        b.reset();
      }
    }
  }

  /**
   * Go: TestStreamFlushesEachEvent. The stream sends one event, flushes, and waits until the
   * reader has decoded it; only then sends the next. Without a flush through the encoder the first
   * event never arrives and the read times out. The stream ends complete (the gzip trailer).
   */
  @Test
  void eachEventReachesTheReaderBeforeTheStreamEnds() throws Exception {
    CountDownLatch release = new CountDownLatch(1);
    Response stream =
        ResponseCompression.middleware()
            .handle(
                Request.of(new RawRequest(Method.GET, "/ui/x", null, Map.of("accept-encoding", List.of("gzip")), InputStream.nullInputStream(), -1, 1024, "HTTP/1.1")),
                request ->
                    Response.stream(
                        200,
                        "text/event-stream",
                        out -> {
                          out.write("event: datastar-patch-elements\ndata: elements <div id=\"first\">one</div>\n\n".getBytes(StandardCharsets.UTF_8));
                          out.flush();
                          try {
                            if (!release.await(5, TimeUnit.SECONDS)) {
                              throw new IOException("the reader never saw the first event");
                            }
                          } catch (InterruptedException e) {
                            Thread.currentThread().interrupt();
                            throw new IOException(e);
                          }
                          out.write("event: datastar-patch-elements\ndata: elements <div id=\"second\">two</div>\n\n".getBytes(StandardCharsets.UTF_8));
                          out.flush();
                        }));
    assertThat(stream.header("Content-Encoding")).isEqualTo("gzip");
    assertThat(stream.contentType()).isEqualTo("text/event-stream");
    assertThat(stream.headerValues("Vary")).containsExactly("Accept-Encoding");

    PipedInputStream wire = new PipedInputStream(1 << 16);
    PipedOutputStream conn = new PipedOutputStream(wire);
    ExecutorService pool = Executors.newFixedThreadPool(2);
    try {
      Future<?> writer =
          pool.submit(
              () -> {
                try (conn) {
                  return stream.writeBody(conn);
                }
              });
      Future<String> first =
          pool.submit(
              () -> {
                InputStream in = new GZIPInputStream(wire);
                String one = readEvent(in);
                assertThat(one).contains("<div id=\"first\">one</div>");
                release.countDown();
                String two = readEvent(in);
                assertThat(two).contains("<div id=\"second\">two</div>");
                // a complete stream: the trailer is there, nothing but blank lines is left
                assertThat(in.readAllBytes()).isEmpty();
                return one + two;
              });
      assertThat(first.get(10, TimeUnit.SECONDS)).contains("one").contains("two");
      assertThat(writer.get(10, TimeUnit.SECONDS)).isEqualTo(true);
    } finally {
      pool.shutdownNow();
    }
  }

  /** The whole answer of a stream, as the test client reads it: complete and decodable. */
  @Test
  void aWholeStreamDecodesCompletely() throws Exception {
    TestClient c =
        client(
            r ->
                Response.stream(
                    200,
                    "text/event-stream",
                    out -> {
                      for (int i = 0; i < 20; i++) {
                        out.write(("event: e\ndata: row " + i + "\n\n").getBytes(StandardCharsets.UTF_8));
                        out.flush();
                      }
                    }));
    TestResponse r = c.get("/ui/x").header("Accept-Encoding", "gzip").send();
    assertThat(r.header("Content-Encoding")).isEqualTo("gzip");
    String text = new String(gunzip(r.bytes()), StandardCharsets.UTF_8);
    assertThat(text).contains("data: row 0\n").contains("data: row 19\n");
    ByteArrayOutputStream sink = new ByteArrayOutputStream();
    sink.writeBytes(text.getBytes(StandardCharsets.UTF_8));
    assertThat(sink.size()).isGreaterThan(r.bytes().length);
  }
}
