package io.logres.seroni.http;

import io.logres.seroni.validate.ValidationException;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.core.ErrorOrigin;
import io.logres.seroni.core.LogCapture;
import io.logres.seroni.core.ServiceError;
import java.net.ConnectException;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;

/**
 * What is logged for a request that failed (http contract, section 5; tracing contract, section 9
 * rules 7 and 8): one ERROR line for a failure, none for an expected outcome, and the access line
 * names the error's code and where it was made.
 */
class FailedRequestLogTest {

  static final String ACCESS = "io.logres.seroni.http.access";

  /** A 5xx service error whose maker already logged it, as the use-case runner's INTERNAL is. */
  record ReportedFailure(int httpStatus, String code, String message, Map<String, String> details)
      implements ServiceError {
    @Override
    public boolean reported() {
      return true;
    }
  }

  /** A 5xx service error nobody logged, with a cause that must stay out of the answer. */
  record LedgerDown(int httpStatus, String code, String message, Map<String, String> details, Throwable cause)
      implements ServiceError {}

  record Order(String id) {}

  static final Operation<NoBody, Order> SHIP =
      Operation.post("/shipments", Order.class).id("shipOrder").error(409, "ORDER_NOT_PAID", "not paid").build();

  static String logs;

  @BeforeAll
  static void sendEveryKindOfRequestOnce() {
    Routes routes = new Routes();
    routes.get("/ok", r -> Response.ok(Map.of("fine", true)));
    routes.post(
        "/orders/{id}/cancel",
        r -> {
          throw new HttpException(409, "ORDER_NOT_OPEN", "The order is cancelled and cannot change.");
        });
    routes.get("/orders/{id}", r -> HttpErrors.notFound("no such order"));
    routes.declare(List.of(SHIP));
    routes.bind(SHIP, r -> Outcome.failed(409, "ORDER_NOT_PAID", "The order is not paid."));
    routes.get(
        "/rates",
        r -> {
          throw new IllegalStateException(
              "loading the rates", new ConnectException("dial 10.0.0.7:443: connection refused"));
        });
    routes.get(
        "/platform",
        r -> {
          throw new HttpException(502, "PLATFORM_ERROR", "the platform refused or could not be reached");
        });
    routes.get(
        "/unreported",
        r ->
            HttpErrors.of(
                new LedgerDown(
                    502,
                    "LEDGER_DOWN",
                    "The ledger could not be reached.",
                    Map.of(),
                    new ConnectException("dial 10.0.0.9:5432: connection refused"))));
    routes.get(
        "/usecase",
        r -> HttpErrors.of(new ReportedFailure(500, "EXECUTE", "The operation could not be completed (EXECUTE).", Map.of())));
    routes.get("/answered", r -> HttpErrors.error(503, "UNAVAILABLE", "the handler logged this itself"));
    TestClient client = TestClient.of(routes);

    try (LogCapture capture = LogCapture.start()) {
      assertThat(client.get("/ok").send().status()).isEqualTo(200);
      assertThat(client.post("/orders/ord_1/cancel?token=secret").jsonBody("{}").send().status()).isEqualTo(409);
      assertThat(client.get("/orders/ord_2").send().status()).isEqualTo(404);
      TestResponse notPaid = client.post("/shipments").send();
      assertThat(notPaid.status()).isEqualTo(409);
      assertThat(notPaid.body()).isEqualTo("{\"error\":\"ORDER_NOT_PAID\",\"message\":\"The order is not paid.\"}");
      TestResponse rates = client.get("/rates").send();
      assertThat(rates.status()).isEqualTo(500);
      assertThat(rates.body()).isEqualTo("{\"error\":\"INTERNAL\",\"message\":\"internal error\"}");
      TestResponse platform = client.get("/platform").send();
      assertThat(platform.status()).isEqualTo(502);
      assertThat(platform.body())
          .isEqualTo("{\"error\":\"PLATFORM_ERROR\",\"message\":\"the platform refused or could not be reached\"}");
      TestResponse ledger = client.get("/unreported").send();
      assertThat(ledger.status()).isEqualTo(502);
      assertThat(ledger.body()).isEqualTo("{\"error\":\"LEDGER_DOWN\",\"message\":\"The ledger could not be reached.\"}");
      assertThat(client.get("/usecase").send().status()).isEqualTo(500);
      assertThat(client.get("/answered").send().status()).isEqualTo(503);
      logs = capture.text();
    }
  }

  @AfterAll
  static void forget() {
    logs = "";
  }

  /** The logged lines that contain every one of the given parts. */
  private static List<String> lines(String... parts) {
    return logs.lines().filter(line -> List.of(parts).stream().allMatch(line::contains)).toList();
  }

  @Test
  void aRequestThatSucceededHasNoErrorFields() {
    List<String> access = lines(ACCESS, "GET /ok 200");
    assertThat(access).hasSize(1);
    assertThat(access.get(0)).doesNotContain("error_");
  }

  @Test
  void anExpectedOutcomeIsOnTheAccessLineOnlyWithItsCodeAndWhereItWasMade() {
    List<String> thrown = lines(ACCESS, "POST /orders/{id}/cancel 409");
    assertThat(thrown).hasSize(1);
    assertThat(thrown.get(0))
        .contains("error_code=ORDER_NOT_OPEN")
        .contains("error_origin=http.FailedRequestLogTest.lambda$sendEveryKindOfRequestOnce$")
        .contains("(FailedRequestLogTest.java:");

    // a response a handler returned says the same
    List<String> returned = lines(ACCESS, "GET /orders/{id} 404");
    assertThat(returned).hasSize(1);
    assertThat(returned.get(0)).contains("error_code=NOT_FOUND").contains("error_origin=http.FailedRequestLogTest.");
    List<String> outcome = lines(ACCESS, "POST /shipments 409");
    assertThat(outcome).hasSize(1);
    assertThat(outcome.get(0)).contains("error_code=ORDER_NOT_PAID").contains("error_origin=http.FailedRequestLogTest.");

    assertThat(lines("ERROR", "ORDER_NOT_OPEN")).isEmpty();
    assertThat(lines("ERROR", "NOT_FOUND")).isEmpty();
    assertThat(lines("ERROR", "ORDER_NOT_PAID")).isEmpty();
    // neither the query nor the path is logged
    assertThat(logs).doesNotContain("secret").doesNotContain("ord_1").doesNotContain("ord_2");
  }

  @Test
  void anUnhandledExceptionIsOneErrorLineWithItsTypeBeneathTheContext() {
    List<String> failure = lines("unhandled exception (correlation id ");
    assertThat(failure).hasSize(1);
    assertThat(failure.get(0))
        .contains("ERROR")
        .contains("correlation_id=")
        .contains("method=GET")
        .contains("route=/rates")
        .contains("error=loading the rates: dial 10.0.0.7:443: connection refused")
        .contains("error_type=java.lang.IllegalStateException");
    List<String> access = lines(ACCESS, "GET /rates 500");
    assertThat(access).hasSize(1);
    assertThat(access.get(0)).contains("error_code=INTERNAL");
  }

  @Test
  void aServerErrorNobodyLoggedIsLoggedHereOnce() {
    List<String> thrown = lines("request failed (correlation id ", "route=/platform");
    assertThat(thrown).hasSize(1);
    assertThat(thrown.get(0))
        .contains("ERROR")
        .contains("method=GET")
        .contains("error=the platform refused or could not be reached")
        .contains("error_type=io.logres.seroni.http.HttpException")
        .contains("error_code=PLATFORM_ERROR")
        .contains("error_origin=http.FailedRequestLogTest.");

    List<String> returned = lines("request failed (correlation id ", "route=/unreported");
    assertThat(returned).hasSize(1);
    assertThat(returned.get(0))
        .contains("ERROR")
        .contains("error=The ledger could not be reached.")
        .contains("error_type=" + LedgerDown.class.getName())
        .contains("error_code=LEDGER_DOWN")
        .contains("error_cause=dial 10.0.0.9:5432: connection refused")
        .contains("error_cause_type=java.net.ConnectException");
    assertThat(lines(ACCESS, "GET /unreported 502").get(0)).contains("error_code=LEDGER_DOWN");
  }

  @Test
  void aServerErrorItsMakerLoggedIsNotLoggedAgain() {
    assertThat(lines("ERROR", "route=/usecase")).isEmpty();
    List<String> access = lines(ACCESS, "GET /usecase 500");
    assertThat(access).hasSize(1);
    assertThat(access.get(0)).contains("error_code=EXECUTE").doesNotContain("error_origin");
  }

  @Test
  void anEnvelopeAHandlerBuiltItselfIsNotAFailureOfTheMapping() {
    assertThat(lines("ERROR", "route=/answered")).isEmpty();
    List<String> access = lines(ACCESS, "GET /answered 503");
    assertThat(access).hasSize(1);
    assertThat(access.get(0)).contains("error_code=UNAVAILABLE");
  }

  @Test
  void anHttpExceptionSaysWhereItWasMade() {
    for (ErrorOrigin origin :
        List.of(
            new HttpException(418, "TEAPOT", "no").origin(),
            new HttpException(418, "TEAPOT", "no", Map.of("k", "v")).origin(),
            ValidationException.of("name", "REQUIRED", "is required").origin())) {
      assertThat(origin).isNotNull();
      assertThat(origin.function()).isEqualTo("http.FailedRequestLogTest.anHttpExceptionSaysWhereItWasMade");
      assertThat(origin.file()).isEqualTo("FailedRequestLogTest.java");
    }
    HttpException e = new HttpException(409, "TAKEN", "already taken", Map.of("k", "v"));
    // the origin is for the log: the envelope is what it was
    assertThat(e.toResponse().headers()).containsExactly(new Response.Header("Content-Type", "application/json"));
    assertThat(e.errorFields().keySet()).containsExactly("error_code", "error_origin");
  }
}
