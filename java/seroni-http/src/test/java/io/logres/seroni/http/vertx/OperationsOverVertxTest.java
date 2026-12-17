package io.logres.seroni.http.vertx;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.http.Http;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.PathParam;
import io.logres.seroni.http.openapi.OpenApi;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The HTTP server knows the declared operations and claims the openapi command. */
class OperationsOverVertxTest {

  @TempDir Path dir;

  record Greeting(String text, @Nullable String note) {}

  static final PathParam<String> NAME = PathParam.string("name");
  static final Operation<NoBody, Greeting> GREET =
      Operation.get("/greet/{name}", Greeting.class).id("greet").path(NAME).build();

  /** A response the document cannot describe: Optional is refused (house rule: never a field). */
  record Bad(String text, java.util.Optional<String> note) {}

  static final Operation<NoBody, Bad> BAD = Operation.get("/bad", Bad.class).id("bad").build();

  static final Operation<NoBody, Greeting> PRIVATE =
      Operation.get("/private", Greeting.class).id("private").requiresContext().build();

  @Test
  void aDeclaredAndBoundOperationIsServed() throws Exception {
    App app = App.create("greeter", AppOptions.builder().configDirectory(dir).environment(Apps.env()).build());
    Http.declare(app).info("greeter", "1").declare(GREET);
    try (var running =
        app.start(
            boot -> {
              Http.Server http = Http.build(boot);
              http.routes()
                  .forModule("api")
                  .bind(GREET, r -> Outcome.ok(new Greeting("hello " + r.path(NAME), null)));
              return http;
            })) {
      HttpResponse<String> r =
          HttpClient.newHttpClient()
              .send(
                  HttpRequest.newBuilder(URI.create(Apps.url(running, "/greet/ada"))).build(),
                  HttpResponse.BodyHandlers.ofString());
      assertThat(r.statusCode()).isEqualTo(200);
      assertThat(r.body()).isEqualTo("{\"text\":\"hello ada\"}");
    }
  }

  @Test
  void aDeclaredOperationThatNoModuleBindsFailsStartUp() {
    App app = App.create("greeter", AppOptions.builder().configDirectory(dir).environment(Apps.env()).build());
    Http.declare(app).info("greeter", "1").declare(GREET);
    Throwable t = catchThrowable(() -> app.start(Http::build).close());

    assertThat(t).isInstanceOf(StartupException.class).hasMessageContaining("operation greet is declared but not bound");
  }

  @Test
  @SuppressWarnings("unchecked")
  void anOperationTheDocumentCannotDescribeFailsStartUpNotOnlyTheOpenapiCommand() {
    App app = App.create("greeter", AppOptions.builder().configDirectory(dir).environment(Apps.env()).build());
    Http.declare(app).info("greeter", "1").declare(GREET, BAD);
    Throwable t =
        catchThrowable(
            () ->
                app.start(
                        boot -> {
                          Http.Server http = Http.build(boot);
                          for (Operation<NoBody, ?> op : new Operation[] {GREET, BAD}) {
                            http.routes()
                                .forModule("api")
                                .bind((Operation<NoBody, Object>) op, r -> Outcome.failed(500, "NO", "no"));
                          }
                          return http;
                        })
                    .close());

    assertThat(t)
        .isInstanceOf(StartupException.class)
        .hasMessageContaining("OpenAPI")
        .hasMessageContaining("Optional is refused");
  }

  @Test
  @SuppressWarnings("unchecked")
  void startUpDoesNotNeedTheDocumentsInfoOrSecuritySchemes() throws Exception {
    // those are the openapi command's and OpenApiTesting's concern; start-up checks the schemas
    App app = App.create("greeter", AppOptions.builder().configDirectory(dir).environment(Apps.env()).build());
    Http.declare(app);
    Declarer api = app.module("api");
    OpenApi.declare(api, GREET, PRIVATE);
    try (var running =
        app.start(
            boot -> {
              Http.Server http = Http.build(boot);
              http.contextResolver(
                  r -> {
                    throw new IllegalStateException("not called");
                  });
              for (Operation<NoBody, ?> op : new Operation[] {GREET, PRIVATE}) {
                http.routes()
                    .forModule("api")
                    .bind((Operation<NoBody, Object>) op, r -> Outcome.failed(500, "NO", "no"));
              }
              return http;
            })) {
      assertThat(running.services().port()).isPositive();
    }
  }

  @Test
  void theOpenapiCommandWritesTheDocumentWithoutStartingTheServer() {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    // HTTP_PORT is not given: port 8080 might be taken; nothing may bind
    App app =
        App.create(
            "greeter",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of())
                .output(new PrintStream(out, true, StandardCharsets.UTF_8))
                .build());
    Http.declare(app).info("greeter", "1").declare(GREET);
    var launch =
        app.launchAction(
            new String[] {"openapi"},
            boot -> {
              throw new IllegalStateException("must not boot for openapi");
            });

    assertThat(launch).isEqualTo(new App.LaunchResult.Ran<>(0));
    String doc = out.toString(StandardCharsets.UTF_8);
    assertThat(doc).startsWith("{\n  \"openapi\": \"3.1.0\",").contains("\"operationId\": \"greet\"");
  }
}
