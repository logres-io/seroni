package io.logres.seroni.http.vertx;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalStateException;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Criticality;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.RouteOptions;
import io.logres.seroni.http.Routes;
import io.logres.seroni.validate.ValidationException;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.Trace;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

class VertxHttpModuleTest {

  private static final ObjectMapper MAPPER = new ObjectMapper();

  @TempDir Path dir;

  private final HttpClient client = HttpClient.newHttpClient();

  private HttpResponse<String> get(Running<Http.Server> app, String path) throws Exception {
    return client.send(HttpRequest.newBuilder(URI.create(Apps.url(app, path))).build(), HttpResponse.BodyHandlers.ofString());
  }

  private static JsonNode json(HttpResponse<String> r) throws Exception {
    return MAPPER.readTree(r.body());
  }

  @Test
  void aRequestHandsOverEveryHeaderByLowerCaseName() throws Exception {
    try (var app =
        Apps.start(dir, Apps.env(), r -> r.get("/h", req -> Response.ok(Map.of(
            "trace", req.headers().get("x-request-trace"),
            "accept", req.headers().get("accept"),
            "readOnly", isReadOnly(req.headers())))))) {
      HttpResponse<String> r =
          client.send(
              HttpRequest.newBuilder(URI.create(Apps.url(app, "/h"))).header("X-Request-Trace", "t-1").header("Accept", "application/json").build(),
              HttpResponse.BodyHandlers.ofString());
      assertThat(r.statusCode()).isEqualTo(200);
      assertThat(json(r).get("trace").get(0).asString()).isEqualTo("t-1");
      assertThat(json(r).get("accept").get(0).asString()).isEqualTo("application/json");
      assertThat(json(r).get("readOnly").asBoolean()).isTrue();
    }
  }

  @Test
  void aRealRequestIsASpanAndItsResponseSaysWhichTrace() throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env(),
            r -> r.get("/traced", req -> Response.ok(Map.of("traceparent", Trace.context().map(SpanContext::traceparent).orElse("")))))) {
      HttpResponse<String> r = get(app, "/traced");
      assertThat(r.statusCode()).isEqualTo(200);
      String header = r.headers().firstValue("traceparent").orElseThrow();
      assertThat(header).matches("00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]");
      assertThat(json(r).get("traceparent").asString())
          .as("the handler runs inside the request's span, on Vert.x's thread")
          .isEqualTo(header);
      // a caller's trace is continued: the id is the caller's, the span is this service's
      HttpResponse<String> continued =
          client.send(
              HttpRequest.newBuilder(URI.create(Apps.url(app, "/traced")))
                  .header("traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00")
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertThat(continued.headers().firstValue("traceparent").orElseThrow())
          .startsWith("00-4bf92f3577b34da6a3ce929d0e0e4736-")
          .doesNotContain("00f067aa0ba902b7");
    }
  }

  private static boolean isReadOnly(Map<String, List<String>> headers) {
    try {
      headers.put("x-new", List.of("v"));
      return false;
    } catch (UnsupportedOperationException e) {
      return true;
    }
  }

  @Test
  void answersARealRequestThroughTheFullPipeline() throws Exception {
    try (var app =
        Apps.start(dir, Apps.env(), r -> r.get("/orders/{id}", req -> Response.ok(Map.of("id", req.pathParam("id"), "q", String.valueOf(req.query("q"))))))) {
      HttpResponse<String> r =
          client.send(
              HttpRequest.newBuilder(URI.create(Apps.url(app, "/orders/a%20b?q=1+2"))).header("X-Correlation-Id", "c-1").build(),
              HttpResponse.BodyHandlers.ofString());
      assertThat(r.statusCode()).isEqualTo(200);
      assertThat(r.headers().firstValue("content-type")).hasValue("application/json");
      assertThat(r.headers().firstValue("x-correlation-id")).hasValue("c-1");
      assertThat(json(r).get("id").asString()).isEqualTo("a b");
      assertThat(json(r).get("q").asString()).isEqualTo("1 2");
      assertThat(r.headers().firstValue("content-length")).isPresent();
    }
  }

  @Test
  void moduleOrderIsIrrelevantTheVertxModuleMayComeFirst() throws Exception {
    App fw = App.create("test", AppOptions.builder().configDirectory(dir).environment(Apps.env()).build());
    Http.declare(fw);
    try (var app =
        fw.start(
            boot -> {
              Http.Server http = Http.build(boot);
              http.routes().forModule("late").get("/late", req -> Response.text(200, "late"));
              return http;
            })) {
      assertThat(get(app, "/late").statusCode()).isEqualTo(200);
      assertThat(get(app, "/health/live").statusCode()).isEqualTo(200);
    }
  }

  @Test
  void neverSendsAServerHeaderOrVersion() throws Exception {
    try (var app = Apps.start(dir, Apps.env(), r -> r.get("/x", req -> Response.text(200, "x")))) {
      HttpResponse<String> ok = get(app, "/x");
      HttpResponse<String> notFound = get(app, "/nope");
      for (HttpResponse<String> r : List.of(ok, notFound)) {
        assertThat(r.headers().firstValue("server")).isEmpty();
        assertThat(r.headers().firstValue("x-powered-by")).isEmpty();
        assertThat(r.body()).doesNotContain("Vert.x").doesNotContain("at org.");
      }
      assertThat(notFound.statusCode()).isEqualTo(404);
      assertThat(json(notFound).get("error").asString()).isEqualTo("NOT_FOUND");
    }
  }

  @Test
  void handlersRunOnVirtualThreads() throws Exception {
    try (var app =
        Apps.start(dir, Apps.env(), r -> r.get("/v", req -> Response.ok(Map.of("virtual", Thread.currentThread().isVirtual()))))) {
      assertThat(json(get(app, "/v")).get("virtual").asBoolean()).isTrue();
    }
  }

  @Test
  void portZeroBindsAFreePortAndReportsIt() throws Exception {
    try (var a = Apps.start(dir, Apps.env(), r -> {});
        var b = Apps.start(dir, Apps.env(), r -> {})) {
      int pa = a.services().port();
      int pb = b.services().port();
      assertThat(pa).isPositive();
      assertThat(pb).isPositive().isNotEqualTo(pa);
      assertThat(get(a, "/health/live").statusCode()).isEqualTo(200);
    }
  }

  @Test
  void aBodyOverTheLimitByContentLengthIs413AndTheConnectionCloses() throws Exception {
    try (var app =
        Apps.start(dir, Apps.env("HTTP_MAX_BODY_BYTES", "100"), r -> r.post("/in", req -> Response.ok(Map.of("n", req.bodyBytes().length))))) {
      int port = app.services().port();
      try (RawHttp raw = new RawHttp(port)) {
        String body = "x".repeat(1000);
        raw.send("POST /in HTTP/1.1\r\nHost: l\r\nContent-Length: 1000\r\n\r\n" + body);
        RawHttp.Reply reply = raw.read();
        assertThat(reply.status()).isEqualTo(413);
        assertThat(reply.headers().get("connection")).isEqualToIgnoringCase("close");
        assertThat(MAPPER.readTree(reply.body()).get("error").asString()).isEqualTo("PAYLOAD_TOO_LARGE");
        assertThat(raw.isClosedByPeer()).isTrue();
      }
    }
  }

  @Test
  void aBodyOverTheLimitWhileReadingIs413() throws Exception {
    try (var app =
        Apps.start(dir, Apps.env("HTTP_MAX_BODY_BYTES", "100"), r -> r.post("/in", req -> Response.ok(Map.of("n", req.bodyBytes().length))))) {
      // no Content-Length: a chunked body
      HttpRequest chunked =
          HttpRequest.newBuilder(URI.create(Apps.url(app, "/in")))
              .POST(HttpRequest.BodyPublishers.ofInputStream(() -> new java.io.ByteArrayInputStream("y".repeat(5000).getBytes(StandardCharsets.UTF_8))))
              .build();
      HttpResponse<String> r = client.send(chunked, HttpResponse.BodyHandlers.ofString());
      assertThat(r.statusCode()).isEqualTo(413);
      assertThat(json(r).get("error").asString()).isEqualTo("PAYLOAD_TOO_LARGE");
    }
  }

  @Test
  void aBodyWithinTheLimitIsRead() throws Exception {
    try (var app =
        Apps.start(dir, Apps.env("HTTP_MAX_BODY_BYTES", "100"), r -> r.post("/in", req -> Response.ok(Map.of("n", req.bodyBytes().length))))) {
      HttpResponse<String> r =
          client.send(
              HttpRequest.newBuilder(URI.create(Apps.url(app, "/in"))).POST(HttpRequest.BodyPublishers.ofString("z".repeat(100))).build(),
              HttpResponse.BodyHandlers.ofString());
      assertThat(json(r).get("n").asInt()).isEqualTo(100);
    }
  }

  @Test
  void headRequestsHaveNoBody() throws Exception {
    try (var app = Apps.start(dir, Apps.env(), r -> r.get("/x", req -> Response.text(200, "hello")))) {
      HttpResponse<String> r =
          client.send(
              HttpRequest.newBuilder(URI.create(Apps.url(app, "/x"))).method("HEAD", HttpRequest.BodyPublishers.noBody()).build(),
              HttpResponse.BodyHandlers.ofString());
      assertThat(r.statusCode()).isEqualTo(200);
      assertThat(r.body()).isEmpty();
    }
  }

  @Test
  void anUnsupportedMethodIs405() throws Exception {
    try (var app = Apps.start(dir, Apps.env(), r -> r.get("/x", req -> Response.text(200, "hello")));
        RawHttp raw = new RawHttp(app.services().port())) {
      raw.send("TRACE /x HTTP/1.1\r\nHost: l\r\n\r\n");
      assertThat(raw.read().status()).isEqualTo(405);
    }
  }

  @Test
  void streamedBodiesAreFlushedPerWrite() throws Exception {
    CountDownLatch clientSawFirst = new CountDownLatch(1);
    try (var app =
        Apps.start(
            dir,
            Apps.env(),
            r ->
                r.get(
                    "/s",
                    req ->
                        Response.stream(
                            200,
                            "text/event-stream",
                            out -> {
                              out.write("first\n".getBytes(StandardCharsets.UTF_8));
                              out.flush();
                              try {
                                if (!clientSawFirst.await(5, TimeUnit.SECONDS)) {
                                  throw new IOException("client never saw the first chunk");
                                }
                              } catch (InterruptedException e) {
                                Thread.currentThread().interrupt();
                              }
                              out.write("second\n".getBytes(StandardCharsets.UTF_8));
                            })))) {
      HttpResponse<InputStream> r =
          client.send(HttpRequest.newBuilder(URI.create(Apps.url(app, "/s"))).build(), HttpResponse.BodyHandlers.ofInputStream());
      assertThat(r.headers().firstValue("content-type")).hasValue("text/event-stream");
      try (InputStream in = r.body()) {
        byte[] first = in.readNBytes(6);
        assertThat(new String(first, StandardCharsets.UTF_8)).isEqualTo("first\n");
        clientSawFirst.countDown();
        assertThat(new String(in.readAllBytes(), StandardCharsets.UTF_8)).isEqualTo("second\n");
      }
    }
  }

  // ---- health -------------------------------------------------------------------------------

  @Test
  void liveIsAlwaysUp() throws Exception {
    try (var app = Apps.start(dir, Apps.env(), r -> {})) {
      HttpResponse<String> r = get(app, "/health/live");
      assertThat(r.statusCode()).isEqualTo(200);
      assertThat(r.body()).isEqualTo("{\"status\":\"UP\"}");
    }
  }

  @Test
  void readyReportsEveryCheck() throws Exception {
    try (var app = Apps.start(dir, Apps.env(), r -> {}, (boot, http) -> boot.health().add("good", () -> {}))) {
      HttpResponse<String> r = get(app, "/health/ready");
      assertThat(r.statusCode()).isEqualTo(200);
      assertThat(r.body()).isEqualTo("{\"status\":\"UP\",\"checks\":{\"good\":{\"status\":\"UP\"}}}");
    }
  }

  @Test
  void readyIs503WithTheReasonWhenACheckIsDownOrTimesOut() throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env("APP_HEALTH_TIMEOUT", "200ms"),
            r -> {},
            (boot, http) -> {
              boot.health()
                  .add(
                      "bad",
                      () -> {
                        throw new IllegalStateException("db unreachable");
                      });
              boot.health().add("slow", () -> Thread.sleep(5000));
              boot.health().add("good", () -> {});
            })) {
      HttpResponse<String> r = get(app, "/health/ready");
      assertThat(r.statusCode()).isEqualTo(503);
      JsonNode body = json(r);
      assertThat(body.get("status").asString()).isEqualTo("DOWN");
      assertThat(body.get("checks").get("bad").get("status").asString()).isEqualTo("DOWN");
      assertThat(body.get("checks").get("bad").get("reason").asString()).contains("db unreachable");
      assertThat(body.get("checks").get("slow").get("status").asString()).isEqualTo("TIMED_OUT");
      assertThat(body.get("checks").get("good").get("status").asString()).isEqualTo("UP");
      assertThat(get(app, "/health/live").statusCode()).isEqualTo(200);
    }
  }

  @Test
  void readyIs200AndDegradedWhenOnlyAnInformationalCheckIsDown() throws Exception {
    java.util.function.BiConsumer<io.logres.seroni.core.Boot, Http.Server> checks =
        (boot, http) -> {
          boot.health()
              .add(
                  "platform",
                  () -> {
                    throw new IllegalStateException("platform unreachable");
                  },
                  Criticality.INFORMATIONAL);
          boot.health().add("good", () -> {});
        };
    try (var app = Apps.start(dir, Apps.env(), r -> {}, checks)) {
      HttpResponse<String> r = get(app, "/health/ready");
      assertThat(r.statusCode()).isEqualTo(200);
      assertThat(r.body())
          .isEqualTo(
              "{\"status\":\"DEGRADED\",\"checks\":{\"platform\":{\"status\":\"DOWN\","
                  + "\"reason\":\"IllegalStateException: platform unreachable\",\"informational\":true},"
                  + "\"good\":{\"status\":\"UP\"}}}");
    }
    // The same check made critical by configuration takes the application out of rotation.
    try (var app = Apps.start(dir, Apps.env("APP_HEALTH_CRITICAL", "platform"), r -> {}, checks)) {
      HttpResponse<String> r = get(app, "/health/ready");
      assertThat(r.statusCode()).isEqualTo(503);
      JsonNode body = json(r);
      assertThat(body.get("status").asString()).isEqualTo("DOWN");
      assertThat(body.get("checks").get("platform").has("informational")).isFalse();
    }
  }

  @Test
  void healthNeedsNoAuthenticationEvenWhenAResolverThrows() throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env(),
            r -> r.get("/secure", req -> Response.noContent(), RouteOptions.requiresContext()),
            (boot, http) ->
                http.contextResolver(
                    r -> {
                      throw new HttpException(401, "UNAUTHENTICATED", "no");
                    }))) {
      assertThat(get(app, "/health/ready").statusCode()).isEqualTo(200);
      assertThat(get(app, "/secure").statusCode()).isEqualTo(401);
    }
  }

  // ---- start-up failures --------------------------------------------------------------------

  @Test
  void bindFailureFailsStartUp() throws Exception {
    try (ServerSocket taken = new ServerSocket(0, 1, InetAddress.getLoopbackAddress())) {
      Throwable t =
          catchThrowable(() -> Apps.start(dir, Apps.env("HTTP_PORT", String.valueOf(taken.getLocalPort())), r -> {}).close());
      assertThat(t).isInstanceOf(StartupException.class);
      List<Problem> problems = ((StartupException) t).problems();
      assertThat(problems).hasSize(1);
      assertThat(problems.getFirst().module()).isEqualTo("http");
      assertThat(problems.getFirst().message()).contains("cannot listen on 127.0.0.1:" + taken.getLocalPort());
    }
  }

  @Test
  void duplicateRoutesAndMissingResolversAreReportedAsStartUpProblems() {
    Throwable t =
        catchThrowable(
            () ->
                Apps.start(
                        dir,
                        Apps.env(),
                        r -> {
                          r.get("/a/{x}", req -> Response.noContent());
                          r.get("/a/{y}", req -> Response.noContent());
                          r.get("/secure", req -> Response.noContent(), RouteOptions.requiresContext());
                        })
                    .close());
    assertThat(t).isInstanceOf(StartupException.class);
    List<Problem> problems = ((StartupException) t).problems();
    assertThat(problems).hasSize(2);
    assertThat(problems).extracting(Problem::message).anyMatch(m -> m.contains("duplicate route")).anyMatch(m -> m.contains("ContextResolver"));
    assertThat(problems).extracting(Problem::module).containsOnly("test");
  }

  @Test
  void aHealthRouteOfTheApplicationCollidesWithTheBuiltInOne() {
    Throwable t = catchThrowable(() -> Apps.start(dir, Apps.env(), r -> r.get("/health/live", req -> Response.noContent())).close());
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(((StartupException) t).problems().getFirst().message()).contains("'http'").contains("'test'");
  }

  @Test
  void routesCannotBeRegisteredOnceListening() throws Exception {
    try (var app = Apps.start(dir, Apps.env(), r -> {})) {
      Routes routes = app.services().routes();
      assertThatIllegalStateException().isThrownBy(() -> routes.get("/late", req -> Response.noContent()));
    }
  }

  @Test
  void invalidSettingsFailStartUp() {
    Throwable t = catchThrowable(() -> Apps.start(dir, Apps.env("HTTP_PORT", "70000"), r -> {}).close());
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("http.port");
    assertThat(catchThrowable(() -> Apps.start(dir, Apps.env("HTTP_PORT", "abc"), r -> {}).close())).isInstanceOf(StartupException.class);
  }

  @Test
  void aValidationErrorFromAHandlerIsAnEnvelopeOverTheWire() throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env(),
            r ->
                r.get(
                    "/v",
                    req -> {
                      throw ValidationException.of("f", "BAD", "is bad");
                    }))) {
      HttpResponse<String> r = get(app, "/v");
      assertThat(r.statusCode()).isEqualTo(400);
      assertThat(json(r).get("details").get("f").asString()).isEqualTo("BAD: is bad");
    }
  }

  @Test
  void readTimeoutAppliesToASilentClient() throws Exception {
    try (var app = Apps.start(dir, Apps.env("HTTP_REQUEST_TIMEOUT", "300ms"), r -> r.post("/in", req -> Response.ok(Map.of("n", req.bodyBytes().length))));
        RawHttp raw = new RawHttp(app.services().port())) {
      raw.send("POST /in HTTP/1.1\r\nHost: l\r\nContent-Length: 10\r\n\r\nabc"); // promises 10, sends 3
      long start = System.nanoTime();
      boolean closed;
      try {
        RawHttp.Reply reply = raw.read();
        closed = reply.status() >= 400;
      } catch (IOException e) {
        closed = true;
      }
      assertThat(closed).isTrue();
      assertThat(Duration.ofNanos(System.nanoTime() - start)).isLessThan(Duration.ofSeconds(5));
    }
  }

  @Test
  void theMetricsEndpointIsOffByDefault() throws Exception {
    try (var app = Apps.start(dir, Apps.env(), r -> {})) {
      assertThat(get(app, "/metrics").statusCode()).isEqualTo(404);
    }
  }

  @Test
  void theMetricsEndpointServesRealRequestMetricsBehindItsToken() throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env(
                "HTTP_METRICS_ENABLED", "true",
                "HTTP_METRICS_PATH", "/internal/metrics",
                "HTTP_METRICS_BEARER_TOKEN", "scrape-me"),
            r -> r.get("/ping", req -> Response.text(200, "pong")))) {
      assertThat(get(app, "/ping").statusCode()).isEqualTo(200);
      assertThat(get(app, "/internal/metrics").statusCode()).isEqualTo(401);
      HttpResponse<String> scraped =
          client.send(
              HttpRequest.newBuilder(URI.create(Apps.url(app, "/internal/metrics")))
                  .header("Authorization", "Bearer scrape-me")
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertThat(scraped.statusCode()).isEqualTo(200);
      assertThat(scraped.headers().firstValue("Content-Type"))
          .hasValue("text/plain; version=0.0.4; charset=utf-8");
      assertThat(scraped.body())
          .contains("fw_http_server_requests_total{method=\"GET\",route=\"/ping\",status=\"200\"} 1\n");
    }
  }

  @Test
  void aMetricsPathThatIsNotLiteralFailsStartUp() {
    Throwable t =
        org.assertj.core.api.Assertions.catchThrowable(
            () ->
                Apps.start(
                        dir,
                        Apps.env("HTTP_METRICS_ENABLED", "true", "HTTP_METRICS_PATH", "/m/{x}"),
                        r -> {})
                    .close());
    assertThat(t).isInstanceOf(StartupException.class);
    assertThat(t.getMessage()).contains("http.metrics.path");
  }

  // ---- CORS from http.cors.* ----------------------------------------------------------------

  private HttpResponse<String> withOrigin(Running<Http.Server> app, String method, String path, String origin, String... headers) throws Exception {
    HttpRequest.Builder b =
        HttpRequest.newBuilder(URI.create(Apps.url(app, path))).method(method, HttpRequest.BodyPublishers.noBody()).header("Origin", origin);
    for (int i = 0; i < headers.length; i += 2) {
      b.header(headers[i], headers[i + 1]);
    }
    return client.send(b.build(), HttpResponse.BodyHandlers.ofString());
  }

  @Test
  void corsIsOffByDefault() throws Exception {
    try (var app = Apps.start(dir, Apps.env(), r -> r.get("/ping", req -> Response.text(200, "pong")))) {
      HttpResponse<String> r = withOrigin(app, "GET", "/ping", "https://app.example.com");
      assertThat(r.headers().firstValue("Access-Control-Allow-Origin")).isEmpty();
    }
  }

  @Test
  void corsFollowsTheHttpCorsSettings() throws Exception {
    try (var app =
        Apps.start(
            dir,
            Apps.env(
                "HTTP_CORS_ALLOWED_ORIGINS", "https://app.example.com, https://admin.example.com",
                "HTTP_CORS_ALLOWED_METHODS", "GET, POST",
                "HTTP_CORS_ALLOWED_HEADERS", "Content-Type, X-Trace",
                "HTTP_CORS_EXPOSED_HEADERS", "X-Correlation-Id, X-Total",
                "HTTP_CORS_MAX_AGE", "1h"),
            r -> r.get("/ping", req -> Response.text(200, "pong")))) {
      HttpResponse<String> ok = withOrigin(app, "GET", "/ping", "https://admin.example.com");
      assertThat(ok.headers().firstValue("Access-Control-Allow-Origin")).hasValue("https://admin.example.com");
      assertThat(ok.headers().firstValue("Access-Control-Allow-Credentials")).isEmpty();
      assertThat(ok.headers().firstValue("Access-Control-Expose-Headers")).hasValue("X-Correlation-Id, X-Total");
      HttpResponse<String> pre =
          withOrigin(app, "OPTIONS", "/ping", "https://app.example.com", "Access-Control-Request-Method", "POST",
              "Access-Control-Request-Headers", "x-trace");
      assertThat(pre.statusCode()).isEqualTo(204);
      assertThat(pre.headers().firstValue("Access-Control-Allow-Methods")).hasValue("GET, POST");
      assertThat(pre.headers().firstValue("Access-Control-Allow-Headers")).hasValue("Content-Type, X-Trace");
      assertThat(pre.headers().firstValue("Access-Control-Max-Age")).hasValue("3600");
      HttpResponse<String> put =
          withOrigin(app, "OPTIONS", "/ping", "https://app.example.com", "Access-Control-Request-Method", "PUT");
      assertThat(put.statusCode()).isEqualTo(403);
    }
  }

  @Test
  void aBadCorsOriginOrMethodFailsStartUp() {
    Throwable mixed =
        catchThrowable(() -> Apps.start(dir, Apps.env("HTTP_CORS_ALLOWED_ORIGINS", "*, https://a.example"), r -> {}).close());
    assertThat(mixed).isInstanceOf(StartupException.class).hasMessageContaining("http.cors");
    Throwable method =
        catchThrowable(
            () -> Apps.start(dir, Apps.env("HTTP_CORS_ALLOWED_ORIGINS", "https://a.example", "HTTP_CORS_ALLOWED_METHODS", "GET, FETCH"), r -> {}).close());
    assertThat(method).isInstanceOf(StartupException.class).hasMessageContaining("http.cors.allowed-methods");
    Throwable path = catchThrowable(() -> Apps.start(dir, Apps.env("HTTP_CORS_ALLOWED_ORIGINS", "https://a.example/x"), r -> {}).close());
    assertThat(path).isInstanceOf(StartupException.class).hasMessageContaining("http.cors");
  }

  // ---- service settings are configuration (config-and-code contract, section 3.4) ------------

  @Test
  void everyHttpKeyInAFileIsReadAndNoneFailsAsRemoved() throws Exception {
    java.nio.file.Files.writeString(
        dir.resolve(".env"),
        "HTTP_PORT=0\nHTTP_MAX_BODY_BYTES=100\nHTTP_REQUEST_TIMEOUT=30s\nHTTP_SHUTDOWN_GRACE=1s\n"
            + "HTTP_METRICS_ENABLED=true\n");
    java.nio.file.Files.writeString(dir.resolve(".env.local"), "HTTP_METRICS_BEARER_TOKEN=t\n");
    try (var app = Apps.start(dir, Map.of(), r -> r.post("/in", req -> Response.ok(Map.of("n", req.bodyBytes().length))))) {
      HttpResponse<String> r =
          client.send(
              HttpRequest.newBuilder(URI.create(Apps.url(app, "/in"))).POST(HttpRequest.BodyPublishers.ofString("z".repeat(101))).build(),
              HttpResponse.BodyHandlers.ofString());
      assertThat(r.statusCode()).isEqualTo(413);
      // the metrics endpoint is at its default path, /metrics, behind the token
      assertThat(get(app, "/metrics").statusCode()).isEqualTo(401);
    }
  }

  @Test
  void theDefaultBodyLimitIsFiveMebibytes() throws Exception {
    try (var app = Apps.start(dir, Apps.env(), r -> r.post("/in", req -> Response.ok(Map.of("n", req.bodyBytes().length))))) {
      for (int size : new int[] {5_242_880, 5_242_881}) {
        HttpResponse<String> r =
            client.send(
                HttpRequest.newBuilder(URI.create(Apps.url(app, "/in"))).POST(HttpRequest.BodyPublishers.ofString("z".repeat(size))).build(),
                HttpResponse.BodyHandlers.ofString());
        assertThat(r.statusCode()).as("body of %d bytes", size).isEqualTo(size == 5_242_880 ? 200 : 413);
      }
    }
  }

  @Test
  void aNegativeBodyLimitFailsStartUp() {
    Throwable t = catchThrowable(() -> Apps.start(dir, Apps.env("HTTP_MAX_BODY_BYTES", "-1"), r -> {}).close());
    assertThat(t).isInstanceOf(StartupException.class).hasMessageContaining("http.max-body-bytes");
    // zero is the lower bound: every body is refused, start-up is fine
    Apps.start(dir, Apps.env("HTTP_MAX_BODY_BYTES", "0"), r -> {}).close();
  }

  @Test
  void aMisspeltKeyUnderHttpFailsStartUpListingTheKeys() throws Exception {
    java.nio.file.Files.writeString(dir.resolve(".env"), "HTTP_PROT=9090\n");
    Throwable t = catchThrowable(() -> Apps.start(dir, Apps.env(), r -> {}).close());
    assertThat(t)
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("HTTP_PROT: unknown setting")
        .hasMessageContaining("HTTP_PORT");
  }

  @Test
  void theRequestCarriesThePeerAddressNeverAForwardedHeader() throws Exception {
    try (var app =
        Apps.start(
            dir, Apps.env(), r -> r.get("/peer", req -> Response.text(200, String.valueOf(req.remoteAddress()))))) {
      HttpResponse<String> answer =
          client.send(
              HttpRequest.newBuilder(URI.create(Apps.url(app, "/peer")))
                  .header("X-Forwarded-For", "198.51.100.1")
                  .build(),
              HttpResponse.BodyHandlers.ofString());
      assertThat(answer.body()).isEqualTo("127.0.0.1");
    }
  }
}
