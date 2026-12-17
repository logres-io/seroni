package io.logres.seroni.http.vertx;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.Running;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.Response;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * Resilience contract section 2.5: the server's own health and metrics routes are never wrapped by
 * the application's global middleware, so a limiter (or any other global refusal) cannot answer a
 * probe with 503.
 */
class HealthExemptionTest {

  @TempDir Path dir;

  private final HttpClient client = HttpClient.newHttpClient();

  private HttpResponse<String> send(Running<Http.Server> app, String method, String path) throws Exception {
    return client.send(
        HttpRequest.newBuilder(URI.create(Apps.url(app, path))).method(method, HttpRequest.BodyPublishers.noBody()).build(),
        HttpResponse.BodyHandlers.ofString());
  }

  @Test
  void healthAndMetricsAnswerWhileEveryGlobalMiddlewareRefuses() throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env("HTTP_METRICS_ENABLED", "true"),
            r -> {
              // refuses every request that reaches it, as a full concurrency limiter would
              r.use((request, next) -> HttpErrors.error(503, "OVERLOADED", "the service is busy, try again shortly"));
              r.get("/app", req -> Response.ok(java.util.Map.of("ok", true)));
            })) {
      assertThat(send(app, "GET", "/app").statusCode()).as("an application route is wrapped").isEqualTo(503);
      assertThat(send(app, "GET", "/health/live").statusCode()).isEqualTo(200);
      assertThat(send(app, "GET", "/health/ready").statusCode()).isEqualTo(200);
      assertThat(send(app, "HEAD", "/health/live").statusCode()).isEqualTo(200);
      assertThat(send(app, "GET", "/metrics").statusCode()).isEqualTo(200);
      assertThat(send(app, "GET", "/health/nope").statusCode()).as("not a server route: wrapped, so 503").isEqualTo(503);
    }
  }
}
