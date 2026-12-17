package io.logres.seroni.http.vertx;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.Running;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.Response;
import java.nio.file.Path;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** HTTP contract section 14: the request line and headers together may be up to 32 KiB. */
class RequestHeaderLimitTest {

  @TempDir Path dir;

  private static String requestWithBearerOf(int bytes) {
    return "GET /who HTTP/1.1\r\nHost: l\r\nAuthorization: Bearer " + "a".repeat(bytes) + "\r\n\r\n";
  }

  private Running<Http.Server> app() {
    return Apps.start(
        dir,
        Apps.env(),
        r -> r.get("/who", req -> Response.ok(Map.of("n", req.header("authorization").length()))));
  }

  @Test
  void aBearerTokenOfTwentyKibibytesReachesItsRoute() throws Exception {
    // An ML-DSA-65 access token is 5.5 KiB for a typical caller and 8 KiB with forty roles: both
    // are over what was left of Vert.x's 8 KiB default once the other headers were counted.
    try (Running<Http.Server> app = app();
        RawHttp raw = new RawHttp(app.services().port())) {
      raw.send(requestWithBearerOf(20 * 1024));
      RawHttp.Reply reply = raw.read();
      assertThat(reply.status()).isEqualTo(200);
      assertThat(reply.body()).contains(String.valueOf("Bearer ".length() + 20 * 1024));
    }
  }

  @Test
  void headersOverTheLimitAre431() throws Exception {
    try (Running<Http.Server> app = app();
        RawHttp raw = new RawHttp(app.services().port())) {
      raw.send(requestWithBearerOf(40 * 1024));
      assertThat(raw.readHeaders().status()).isEqualTo(431);
    }
  }

  @Test
  void theLimitIsThirtyTwoKibibytes() {
    assertThat(HttpServer.MAX_REQUEST_HEADER_BYTES).isEqualTo(32 * 1024);
  }
}
