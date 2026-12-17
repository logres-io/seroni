package io.logres.seroni.http.openapi;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.config.Setting;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Declarer;
import io.logres.seroni.core.App;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The openapi declaration-phase command (contract section 9): no configuration, no services. */
class OpenApiCommandTest {

  @TempDir Path dir;

  private final ByteArrayOutputStream captured = new ByteArrayOutputStream();

  private String out() {
    return captured.toString(StandardCharsets.UTF_8);
  }

  /** The fixture, an HTTP-like module claiming the command, and a module that would need a database. */
  App.LaunchResult<Void> run(Consumer<Declarer> fixture, String... args) {
    App app =
        App.create(
            "fixture",
            AppOptions.builder()
                .configDirectory(dir.resolve("no-config-here"))
                .environment(Map.of())
                .output(new PrintStream(captured, true, StandardCharsets.UTF_8))
                .build());
    app.module("http").declarationCommand(OpenApi.command());
    app.module("db").declare(Setting.string("database.url").asRequired().describedAs("never set in this test"));
    fixture.accept(app.module("fixture"));
    return app.launchAction(
        args,
        b -> {
          throw new IllegalStateException("boot must not run for a declaration-phase command");
        });
  }

  @Test
  void itPrintsTheDocumentWithNoConfigurationEnvironmentOrDatabase() {
    var launch = run(a -> OpenApiFixture.register(a, OpenApiFixture.ALL), "openapi");

    assertThat(launch).isEqualTo(new App.LaunchResult.Ran<>(0));
    assertThat(out()).isEqualTo(OpenApiFixture.fixture());
  }

  @Test
  void itWritesTheFileWithOut() throws Exception {
    Path file = dir.resolve("web/openapi.json");

    var launch = run(a -> OpenApiFixture.register(a, OpenApiFixture.ALL), "openapi", "--out", file.toString());

    assertThat(launch).isEqualTo(new App.LaunchResult.Ran<>(0));
    assertThat(Files.readString(file)).isEqualTo(OpenApiFixture.fixture());
    assertThat(out()).isEqualTo("openapi: wrote " + file + "\n");
  }

  @Test
  void everyProblemIsPrintedAndTheExitCodeIsOne() {
    record Bad(java.util.Optional<String> a) {}
    Operation<NoBody, Bad> bad = Operation.get("/bad", Bad.class).id("getBad").build();
    Operation<NoBody, Bad> unnamed = Operation.get("/unnamed", Bad.class).build();

    var launch = run(a -> OpenApi.declare(a, bad, unnamed), "openapi");

    assertThat(launch).isEqualTo(new App.LaunchResult.Ran<>(1));
    assertThat(out().lines().toList())
        .startsWith("openapi: the document cannot be written (3 problems)")
        .contains(
            "  - the document has no info: call OpenApi.info(app, title, version) once, in register",
            "  - GET /unnamed: an operation needs an id (.id(\"listOrders\"))");
  }

  @Test
  void unknownArgumentsPrintTheUsage() {
    var launch = run(a -> OpenApiFixture.register(a, List.of()), "openapi", "--format", "yaml");

    assertThat(launch).isEqualTo(new App.LaunchResult.Ran<>(2));
    assertThat(out()).isEqualTo("usage: openapi [--out <file>]\n");
  }
}
