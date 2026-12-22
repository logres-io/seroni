package io.logres.seroni.http.vertx;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.LogCapture;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.ResponseCompression;
import io.logres.seroni.http.StreamBody;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStreamWriter;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;

/**
 * A streamed response that fails part-way (http contract, section 8): the client sees a broken
 * transfer, never a short answer that looks complete.
 */
class FailedStreamTest {

  /** What ends a chunked body that is complete. */
  private static final String LAST_CHUNK = "0\r\n\r\n";

  @TempDir Path dir;

  private static final StreamBody THROWS =
      out -> {
        out.write("row1\nrow2\n".getBytes(StandardCharsets.UTF_8));
        out.flush();
        throw new IllegalStateException("the query failed half way");
      };

  /** The usual way to write text: the writer closes the stream on the way out of the failure. */
  private static final StreamBody THROWS_AFTER_CLOSING =
      out -> {
        try (var writer = new OutputStreamWriter(out, StandardCharsets.UTF_8)) {
          writer.write("row1\nrow2\n");
          throw new IllegalStateException("the query failed half way");
        }
      };

  private static final StreamBody THROWS_IO =
      out -> {
        out.write("row1\nrow2\n".getBytes(StandardCharsets.UTF_8));
        out.flush();
        throw new IOException("the query failed half way");
      };

  static Stream<Arguments> failures() {
    return Stream.of(
        Arguments.of("throws", THROWS),
        Arguments.of("throws after closing the stream", THROWS_AFTER_CLOSING),
        Arguments.of("throws an IOException of its own", THROWS_IO));
  }

  @ParameterizedTest(name = "{0}")
  @MethodSource("failures")
  void aFailedStreamHasNoEnd(String name, StreamBody body) throws Exception {
    assertCutOff(body, false);
  }

  @ParameterizedTest(name = "{0}")
  @MethodSource("failures")
  void aFailedStreamHasNoEndWithCompression(String name, StreamBody body) throws Exception {
    assertCutOff(body, true);
  }

  private void assertCutOff(StreamBody body, boolean compressed) throws Exception {
    try (LogCapture log = LogCapture.start();
        var app =
            Apps.start(
                dir,
                Apps.env(),
                r -> {
                  if (compressed) {
                    r.use(ResponseCompression.middleware());
                  }
                  r.get("/list", q -> Response.stream(200, "text/html", body));
                })) {
      String answer = everything(app.services().port(), compressed);
      assertThat(answer).startsWith("HTTP/1.1 200");
      assertThat(answer.contains("content-encoding: gzip")).isEqualTo(compressed);
      assertThat(answer).as("the connection closes without the last chunk").doesNotContain(LAST_CHUNK);
      assertThat(log.text()).contains("the query failed half way").contains("ERROR");
    }
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aStreamThatFailsBeforeItSentAnythingIsAnError(boolean compressed) throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env(),
            r -> {
              if (compressed) {
                r.use(ResponseCompression.middleware());
              }
              r.get(
                  "/list",
                  q ->
                      Response.stream(
                          200,
                          "text/html",
                          out -> {
                            out.write('r'); // still in the buffer
                            throw new IllegalStateException("the query failed");
                          }));
            });
        Socket s = request(app.services().port(), compressed)) {
      InputStream in = s.getInputStream();
      StringBuilder seen = new StringBuilder();
      while (seen.indexOf("internal error") < 0) {
        int b = in.read();
        assertThat(b).as("the end of the connection before the error").isNotNegative();
        seen.append((char) b);
      }
      assertThat(seen.toString())
          .startsWith("HTTP/1.1 500")
          .containsIgnoringCase("Content-Type: application/json")
          .doesNotContainIgnoringCase("Content-Encoding")
          .doesNotContainIgnoringCase("chunked");
    }
  }

  @ParameterizedTest
  @ValueSource(booleans = {false, true})
  void aStreamItsWriterClosedIsComplete(boolean compressed) throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env(),
            r -> {
              if (compressed) {
                r.use(ResponseCompression.middleware());
              }
              r.get(
                  "/list",
                  q ->
                      Response.stream(
                          200,
                          "text/html",
                          out -> {
                            try (var writer = new OutputStreamWriter(out, StandardCharsets.UTF_8)) {
                              writer.write("row1\n");
                            }
                          }));
            })) {
      try (Socket s = request(app.services().port(), compressed)) {
        InputStream in = s.getInputStream();
        StringBuilder seen = new StringBuilder();
        while (seen.indexOf(LAST_CHUNK) < 0) {
          int b = in.read();
          assertThat(b).as("the end of the connection before the last chunk").isNotNegative();
          seen.append((char) b);
        }
      }
    }
  }

  @Test
  void aClientThatWentAwayIsNotAnError() throws Exception {
    CountDownLatch gone = new CountDownLatch(1);
    CountDownLatch ended = new CountDownLatch(1);
    try (LogCapture log = LogCapture.start();
        var app =
            Apps.start(
                dir,
                Apps.env(),
                r ->
                    r.get(
                        "/list",
                        q ->
                            Response.stream(
                                200,
                                "text/html",
                                out -> {
                                  try {
                                    out.write('a');
                                    out.flush();
                                    if (!gone.await(10, TimeUnit.SECONDS)) {
                                      return;
                                    }
                                    while (true) { // until the write finds the client gone
                                      out.write(new byte[64 * 1024]);
                                    }
                                  } catch (InterruptedException e) {
                                    Thread.currentThread().interrupt();
                                  } finally {
                                    ended.countDown();
                                  }
                                })))) {
      try (Socket s = request(app.services().port(), false)) {
        assertThat(s.getInputStream().read()).isNotNegative();
      }
      gone.countDown();
      assertThat(ended.await(10, TimeUnit.SECONDS)).isTrue();
      app.close(); // the request's thread is done when the server has stopped
      assertThat(log.text()).doesNotContain("ERROR");
    }
  }

  private static Socket request(int port, boolean compressed) throws IOException {
    Socket s = new Socket();
    s.connect(new InetSocketAddress("127.0.0.1", port), 2_000);
    s.setSoTimeout((int) Duration.ofSeconds(10).toMillis());
    String accept = compressed ? "Accept-Encoding: gzip\r\n" : "";
    s.getOutputStream()
        .write(("GET /list HTTP/1.1\r\nHost: localhost\r\n" + accept + "\r\n").getBytes(StandardCharsets.US_ASCII));
    s.getOutputStream().flush();
    return s;
  }

  /** Everything the server sends until it closes the connection (a complete answer keeps it open). */
  private static String everything(int port, boolean compressed) throws IOException {
    StringBuilder out = new StringBuilder();
    try (Socket s = request(port, compressed)) {
      InputStream in = s.getInputStream();
      int b;
      while (out.indexOf(LAST_CHUNK) < 0 && (b = in.read()) >= 0) {
        out.append((char) b);
      }
    } catch (java.net.SocketException e) {
      out.append("(reset)"); // broken in another way
    }
    return out.toString().replaceFirst("(?i)content-encoding", "content-encoding");
  }
}
