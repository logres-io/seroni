package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.core.ErrorOrigin;
import io.logres.seroni.core.App;
import io.logres.seroni.core.LogCapture;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.Routes;
import io.logres.seroni.http.TestClient;
import io.logres.seroni.http.TestResponse;
import java.io.IOException;
import java.net.ConnectException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import java.time.InstantSource;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * What a use-case error carries for the log and what the runner logs (write-path contract,
 * section 5; tracing contract, section 9 rules 7 and 8): where the error was made, its cause, and
 * one ERROR line for every {@code INTERNAL} the runner returns.
 */
class UseCaseErrorLogTest {

  static final Instant NOW = Instant.parse("2026-12-03T10:15:30.123Z");
  static final String FAILED = "use case price-thing failed at step ";

  record PriceThing(String id) {}

  static PostgresFixture pg;

  @TempDir Path dir;

  final ClientId acme = new ClientId("acme");
  final InstantSource clock = () -> NOW;
  final RecordingSink sink = new RecordingSink();

  Running<Databases> app;
  UseCases useCases;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void start() throws IOException {
    pg.reset();
    Files.writeString(
        dir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()));
    App fw =
        App.create(
            "app",
            AppOptions.builder()
                .configDirectory(dir)
                .environment(Map.of())
                .instantSource(clock)
                .build());
    Databases.declare(fw);
    app = fw.start(Databases::build);
    useCases = new UseCases(app.services().defaultInstance(), sink, clock, d -> {});
  }

  @AfterEach
  void stop() {
    app.close();
  }

  private Context ctx() {
    return Context.ofService(acme, new PrincipalId("prn_importer"));
  }

  private static UseCase<PriceThing, ThingEvent> priceThing(Execute<PriceThing, ThingEvent> execute) {
    return UseCase.named("price-thing", PriceThing.class, ThingEvent.class)
        .authorize((c, cmd) -> Optional.empty())
        .execute(execute);
  }

  private static UseCaseError error(UseCaseResult<ThingEvent> result) {
    assertThat(result).isInstanceOf(UseCaseResult.Failed.class);
    return ((UseCaseResult.Failed<ThingEvent>) result).error();
  }

  // ---- the error -----------------------------------------------------------------------------

  @Test
  void anErrorRecordsWhereItWasMadeAndItsCauseAndNeitherReachesACaller() {
    UseCaseError made = UseCaseError.notFound("THING_NOT_FOUND", "There is no such thing.");
    ErrorOrigin origin = made.origin();
    assertThat(origin).isNotNull();
    assertThat(origin.function())
        .isEqualTo("usecase.UseCaseErrorLogTest.anErrorRecordsWhereItWasMadeAndItsCauseAndNeitherReachesACaller");
    assertThat(origin.file()).isEqualTo("UseCaseErrorLogTest.java");
    assertThat(made.cause()).isNull();
    assertThat(made.reported()).isFalse();
    // the constructor records it as the factories do, and withDetails keeps it
    assertThat(new UseCaseError(ErrorKind.CONFLICT, "TAKEN", "taken", Map.of()).origin()).isNotNull();
    assertThat(made.withDetails(Map.of("id", "thg_1")).origin()).isEqualTo(origin);

    ConnectException cause = new ConnectException("dial 10.0.0.7:443: connection refused");
    UseCaseError internal = UseCaseError.internal("RATES_UNAVAILABLE").withCause(cause);
    assertThat(internal.cause()).isSameAs(cause);
    assertThat(internal.message()).isEqualTo("The operation could not be completed (RATES_UNAVAILABLE).");
    assertThat(internal.details()).isEmpty();
    assertThat(internal.toString()).doesNotContain("refused").doesNotContain("10.0.0.7");
    assertThat(internal.withCause(null)).isSameAs(internal);

    assertThat(ErrorLog.fields(internal))
        .containsExactly(
            Map.entry(ErrorLog.ERROR, "The operation could not be completed (RATES_UNAVAILABLE)."),
            Map.entry(ErrorLog.TYPE, "io.logres.seroni.usecase.UseCaseError"),
            Map.entry(ErrorLog.KIND, "INTERNAL"),
            Map.entry(ErrorLog.CODE, "RATES_UNAVAILABLE"),
            Map.entry(ErrorLog.ORIGIN, String.valueOf(internal.origin())),
            Map.entry(ErrorLog.CAUSE, "dial 10.0.0.7:443: connection refused"),
            Map.entry(ErrorLog.CAUSE_TYPE, "java.net.ConnectException"));
    assertThat(ErrorLog.fields(made)).doesNotContainKeys(ErrorLog.CAUSE, ErrorLog.CAUSE_TYPE);
  }

  @Test
  void twoErrorsACallerCannotTellApartAreEqualWhereverTheyWereMade() {
    UseCaseError here = UseCaseError.conflict("TAKEN", "already taken");
    UseCaseError there = elsewhere();
    assertThat(here.origin()).isNotEqualTo(there.origin());

    assertThat(here).isEqualTo(there).hasSameHashCodeAs(there);
    assertThat(here.withCause(new IllegalStateException("x"))).isEqualTo(here);
    assertThat(here.asReported()).isEqualTo(here);
    assertThat(here).hasToString("UseCaseError[kind=CONFLICT, code=TAKEN, message=already taken, details={}]");
    // what a caller sees still tells them apart
    assertThat(here).isNotEqualTo(UseCaseError.conflict("TAKEN", "taken"));
    assertThat(here).isNotEqualTo(here.withDetails(Map.of("field", "code")));
    assertThat(here).isNotEqualTo(UseCaseError.businessRule("TAKEN", "already taken"));
  }

  private static UseCaseError elsewhere() {
    return UseCaseError.conflict("TAKEN", "already taken");
  }

  // ---- the runner ----------------------------------------------------------------------------

  @Test
  void anInternalTheUseCaseReturnedIsLoggedOnceWithItsCauseAndWhereItWasMade() {
    ConnectException cause = new ConnectException("dial 10.0.0.7:443: connection refused");
    UseCaseError error;
    List<String> lines;
    String logs;
    try (LogCapture capture = LogCapture.start()) {
      error =
          error(
              useCases.run(
                  priceThing((c, cmd) -> Decision.reject(UseCaseError.internal("RATES_UNAVAILABLE").withCause(cause))),
                  ctx(),
                  new PriceThing("t1")));
      lines = capture.lines(FAILED);
      logs = capture.text();
    }

    assertThat(error.reported()).isTrue();
    assertThat(error.cause()).isSameAs(cause);
    assertThat(error.code()).isEqualTo("RATES_UNAVAILABLE");
    assertThat(lines).hasSize(1);
    assertThat(lines.get(0))
        .contains("ERROR")
        .contains("usecase=price-thing")
        .contains("client=acme")
        .contains("correlation_id=")
        .contains("principal=prn_importer")
        .contains("step=EXECUTE")
        .contains("error=The operation could not be completed (RATES_UNAVAILABLE).")
        .contains("error_type=io.logres.seroni.usecase.UseCaseError")
        .contains("error_kind=INTERNAL")
        .contains("error_code=RATES_UNAVAILABLE")
        .contains("error_origin=usecase.UseCaseErrorLogTest.lambda$anInternalTheUseCaseReturnedIsLoggedOnceWithItsCauseAndWhereItWasMade$")
        .contains("(UseCaseErrorLogTest.java:")
        .contains("error_cause=dial 10.0.0.7:443: connection refused")
        .contains("error_cause_type=java.net.ConnectException")
        .endsWith(FAILED + "EXECUTE");
    // the cause is the line's throwable, so its stack trace follows
    assertThat(logs).contains("java.net.ConnectException: dial 10.0.0.7:443: connection refused");
  }

  @Test
  void whatAStepThrewIsAnInternalNamedByTheStepLoggedOnceWithNoOrigin() {
    ConnectException refused = new ConnectException("dial 10.0.0.7:443: connection refused");
    UseCaseError error;
    List<String> lines;
    try (LogCapture capture = LogCapture.start()) {
      error =
          error(
              useCases.run(
                  priceThing(
                      (c, cmd) -> {
                        throw new RuntimeException("loading the rates", refused);
                      }),
                  ctx(),
                  new PriceThing("t1")));
      lines = capture.lines(FAILED);
    }

    assertThat(error).isEqualTo(UseCaseError.internal("EXECUTE"));
    assertThat(error.reported()).isTrue();
    assertThat(error.origin()).isNull();
    assertThat(error.cause()).hasRootCause(refused);
    assertThat(lines).hasSize(1);
    assertThat(lines.get(0))
        .contains("ERROR")
        .contains("usecase=price-thing")
        .contains("client=acme")
        .contains("step=EXECUTE")
        .contains("error=loading the rates: dial 10.0.0.7:443: connection refused")
        .contains("error_type=java.net.ConnectException")
        .doesNotContain("error_code")
        .doesNotContain("error_origin");
  }

  @Test
  void anExpectedOutcomeIsNotLoggedAtErrorAndStillSaysWhereItWasMade() {
    UseCaseError error;
    String logs;
    try (LogCapture capture = LogCapture.start()) {
      error =
          error(
              useCases.run(
                  priceThing((c, cmd) -> Decision.reject(UseCaseError.notFound("THING_NOT_FOUND", "There is no such thing."))),
                  ctx(),
                  new PriceThing("missing")));
      logs = capture.text();
    }

    assertThat(error.kind()).isEqualTo(ErrorKind.NOT_FOUND);
    assertThat(error.reported()).isFalse();
    assertThat(error.origin()).isNotNull();
    assertThat(logs).doesNotContain("ERROR").doesNotContain(FAILED);
  }

  @Test
  void anInternalFromValidateOrAuthorizeIsLoggedWithItsStep() {
    UseCase<PriceThing, ThingEvent> useCase =
        UseCase.named("price-thing", PriceThing.class, ThingEvent.class)
            .authorize((c, cmd) -> Optional.of(UseCaseError.internal("POLICY_UNAVAILABLE")))
            .execute((c, cmd) -> Decision.reject(UseCaseError.internal("X")));
    UseCaseError error;
    List<String> lines;
    try (LogCapture capture = LogCapture.start()) {
      error = error(useCases.run(useCase, ctx(), new PriceThing("t1")));
      lines = capture.lines(FAILED);
    }

    assertThat(error.code()).isEqualTo("POLICY_UNAVAILABLE");
    assertThat(error.reported()).isTrue();
    assertThat(lines).hasSize(1);
    assertThat(lines.get(0)).contains("step=AUTHORIZE").contains("error_code=POLICY_UNAVAILABLE").endsWith(FAILED + "AUTHORIZE");
  }

  // ---- over HTTP -----------------------------------------------------------------------------

  @Test
  void overHttpOneFailureIsOneErrorLineAndTheCauseNeverReachesTheCaller() {
    ConnectException cause = new ConnectException("dial 10.0.0.7:443: connection refused");
    Routes routes = new Routes();
    routes.post(
        "/things/{id}/price",
        r ->
            switch (useCases.run(
                priceThing((c, cmd) -> Decision.reject(UseCaseError.internal("RATES_UNAVAILABLE").withCause(cause))),
                ctx(),
                new PriceThing(r.pathParam("id")))) {
              case UseCaseResult.Failed<ThingEvent> failed -> HttpErrors.of(failed.error());
              default -> throw new AssertionError("the use case fails");
            });
    // an INTERNAL made outside the runner was logged by nobody, so the error mapping logs it
    routes.get("/rates", r -> HttpErrors.of(UseCaseError.internal("RATES_UNAVAILABLE").withCause(cause)));
    TestClient client = TestClient.of(routes);

    TestResponse viaRunner;
    TestResponse direct;
    String logs;
    List<String> errors;
    List<String> access;
    try (LogCapture capture = LogCapture.start()) {
      viaRunner = client.post("/things/thg_path_7/price?token=hunter2").send();
      direct = client.get("/rates").send();
      logs = capture.text();
      errors = capture.lines("ERROR", "RATES_UNAVAILABLE");
      access = capture.lines("io.logres.seroni.http.access", " 500 ");
    }

    String envelope =
        "{\"error\":\"RATES_UNAVAILABLE\",\"message\":\"The operation could not be completed (RATES_UNAVAILABLE).\"}";
    assertThat(viaRunner.status()).isEqualTo(500);
    assertThat(viaRunner.body()).isEqualTo(envelope);
    assertThat(direct.status()).isEqualTo(500);
    assertThat(direct.body()).isEqualTo(envelope);

    // the runner's line for the first request, the error mapping's for the second
    assertThat(errors).hasSize(2);
    assertThat(errors.get(0)).contains(FAILED + "EXECUTE").contains("error_cause=dial 10.0.0.7:443: connection refused");
    assertThat(errors.get(1))
        .contains("request failed (correlation id ")
        .contains("method=GET")
        .contains("route=/rates")
        .contains("error_kind=INTERNAL")
        .contains("error_cause_type=java.net.ConnectException");
    assertThat(logs).doesNotContain("thg_path_7").doesNotContain("hunter2");
    assertThat(access).hasSize(2);
    assertThat(access.get(0)).contains("POST /things/{id}/price 500").contains("error_code=RATES_UNAVAILABLE").contains("error_origin=usecase.UseCaseErrorLogTest.");
    assertThat(access.get(1)).contains("GET /rates 500").contains("error_code=RATES_UNAVAILABLE");
  }

  @Test
  void anErrorWrittenAsJsonIsTheFourPartsACallerSees() {
    ConnectException cause = new ConnectException("dial 10.0.0.7:443: connection refused");
    Routes routes = new Routes();
    routes.get(
        "/error",
        r ->
            io.logres.seroni.http.Response.json(
                200, UseCaseError.internal("RATES_UNAVAILABLE").withCause(cause).asReported()));

    TestResponse written = TestClient.of(routes).get("/error").send();

    assertThat(written.body())
        .isEqualTo(
            "{\"kind\":\"INTERNAL\",\"code\":\"RATES_UNAVAILABLE\","
                + "\"message\":\"The operation could not be completed (RATES_UNAVAILABLE).\",\"details\":{}}");
  }
}
