package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.net.ConnectException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutionException;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** {@link ErrorLog} and {@link ErrorOrigin} (tracing contract, section 9 rules 7 and 8). */
class ErrorLogTest {

  private static final Logger LOG = LoggerFactory.getLogger(ErrorLogTest.class);

  /** An application's exception that offers fields and records where it was made. */
  static final class ImportException extends RuntimeException implements ErrorFields {
    private static final long serialVersionUID = 1L;
    private final transient @Nullable ErrorOrigin origin;

    ImportException(String message, @Nullable Throwable cause) {
      super(message, cause);
      this.origin = ErrorOrigin.outside(ImportException.class);
    }

    static ImportException of(String file) {
      return new ImportException("import of " + file + " failed", null);
    }

    @Override
    public Map<String, String> errorFields() {
      Map<String, String> fields = new LinkedHashMap<>();
      fields.put(ErrorLog.CODE, "IMPORT_FAILED");
      if (origin != null) {
        fields.put(ErrorLog.ORIGIN, origin.toString());
      }
      return fields;
    }
  }

  /** An exception that offers fields under the keys of the text and the type. */
  static final class Overreaching extends RuntimeException implements ErrorFields {
    private static final long serialVersionUID = 1L;

    Overreaching() {
      super("the real text");
    }

    @Override
    public Map<String, String> errorFields() {
      return Map.of(ErrorLog.ERROR, "replaced", ErrorLog.TYPE, "replaced", "", "no key", "batch", "b_7");
    }
  }

  record Failure(
      int httpStatus,
      String code,
      String message,
      Map<String, String> details,
      @Nullable ErrorOrigin origin,
      @Nullable Throwable cause)
      implements ServiceError {}

  record Plain(int httpStatus, String code, String message, Map<String, String> details)
      implements ServiceError {}

  @Test
  void anOriginNamesTheMethodThatAskedForTheErrorNotTheOneThatBuiltIt() {
    ErrorOrigin made = new ImportException("no", null).origin;
    ErrorOrigin viaFactory = ImportException.of("rates.csv").origin;

    assertThat(made).isNotNull();
    assertThat(made.function())
        .isEqualTo("core.ErrorLogTest.anOriginNamesTheMethodThatAskedForTheErrorNotTheOneThatBuiltIt");
    assertThat(made.file()).isEqualTo("ErrorLogTest.java");
    assertThat(made.line()).isPositive();
    assertThat(made.toString())
        .isEqualTo(made.function() + " (ErrorLogTest.java:" + made.line() + ")");
    // the factory is a method of the error type, so it is skipped too
    assertThat(viaFactory).isNotNull();
    assertThat(viaFactory.function()).isEqualTo(made.function());
    assertThat(viaFactory.line()).isEqualTo(made.line() + 1);
  }

  @Test
  void anOriginPrintsWhatItHas() {
    assertThat(new ErrorOrigin("orders.CancelOrder.execute", "CancelOrder.java", 41))
        .hasToString("orders.CancelOrder.execute (CancelOrder.java:41)");
    assertThat(new ErrorOrigin("orders.CancelOrder.execute", "CancelOrder.java", -1))
        .hasToString("orders.CancelOrder.execute (CancelOrder.java)");
    assertThat(new ErrorOrigin("orders.CancelOrder.execute", "", 0))
        .hasToString("orders.CancelOrder.execute");
  }

  @Test
  void theTextIsTheMessagesOfTheWholeChainAndTheTypeIsTheOneBeneathTheContext() {
    ConnectException refused = new ConnectException("connection refused");
    RuntimeException wrapped =
        new RuntimeException("loading order 7", new UncheckedIOException("reading the row", new IOException(refused)));

    assertThat(ErrorLog.text(wrapped)).isEqualTo("loading order 7: reading the row: connection refused");
    // RuntimeException and UncheckedIOException with a cause are context; IOException is a type of its own
    assertThat(ErrorLog.type(wrapped)).isEqualTo("java.io.IOException");
    assertThat(ErrorLog.type(new ExecutionException(refused))).isEqualTo("java.net.ConnectException");

    // a plain exception is its own text and type, with or without a message
    assertThat(ErrorLog.text(new IllegalStateException("boom"))).isEqualTo("boom");
    assertThat(ErrorLog.type(new RuntimeException("boom"))).isEqualTo("java.lang.RuntimeException");
    assertThat(ErrorLog.text(new NullPointerException())).isEqualTo("NullPointerException");
    // a message that already holds its cause's text is not said twice
    assertThat(ErrorLog.text(new IllegalStateException("sync failed: boom", new IllegalArgumentException("boom"))))
        .isEqualTo("sync failed: boom");
    assertThat(ErrorLog.type(new IllegalStateException("sync failed", new IllegalArgumentException("boom"))))
        .isEqualTo("java.lang.IllegalStateException");
  }

  @Test
  void aFailuresFieldsAreItsTextItsTypeAndWhatTheFirstErrorFieldsInTheChainOffers() {
    ImportException base = ImportException.of("rates.csv");
    Map<String, String> fields = ErrorLog.fields(new RuntimeException("nightly import", base));

    assertThat(fields.keySet())
        .containsExactly(ErrorLog.ERROR, ErrorLog.TYPE, ErrorLog.CODE, ErrorLog.ORIGIN);
    assertThat(fields)
        .containsEntry(ErrorLog.ERROR, "nightly import: import of rates.csv failed")
        .containsEntry(ErrorLog.TYPE, ImportException.class.getName())
        .containsEntry(ErrorLog.CODE, "IMPORT_FAILED");
    assertThat(fields.get(ErrorLog.ORIGIN))
        .startsWith("core.ErrorLogTest.aFailuresFieldsAreItsTextItsTypeAndWhatTheFirstErrorFieldsInTheChainOffers (ErrorLogTest.java:");

    assertThat(ErrorLog.fields(new IllegalStateException("boom")))
        .containsExactly(
            Map.entry(ErrorLog.ERROR, "boom"), Map.entry(ErrorLog.TYPE, "java.lang.IllegalStateException"));
    assertThat(ErrorLog.cause(null)).isEmpty();
    // an error does not replace its own text or type, and a field needs a key
    assertThat(ErrorLog.fields(new Overreaching()))
        .containsExactly(
            Map.entry(ErrorLog.ERROR, "the real text"),
            Map.entry(ErrorLog.TYPE, Overreaching.class.getName()),
            Map.entry("batch", "b_7"));
  }

  @Test
  void anErrorValuesFieldsAreItsMessageCodeOriginAndCauseAndNeverItsDetails() {
    ErrorOrigin origin = new ErrorOrigin("orders.PriceLine.execute", "PriceLine.java", 30);
    ConnectException refused = new ConnectException("dial 10.0.0.7:443: connection refused");
    Failure failure =
        new Failure(502, "RATES_UNAVAILABLE", "The rates could not be read.", Map.of("order", "ord_1"), origin, refused);

    assertThat(ErrorLog.fields(failure))
        .containsExactly(
            Map.entry(ErrorLog.ERROR, "The rates could not be read."),
            Map.entry(ErrorLog.TYPE, Failure.class.getName()),
            Map.entry(ErrorLog.CODE, "RATES_UNAVAILABLE"),
            Map.entry(ErrorLog.ORIGIN, "orders.PriceLine.execute (PriceLine.java:30)"),
            Map.entry(ErrorLog.CAUSE, "dial 10.0.0.7:443: connection refused"),
            Map.entry(ErrorLog.CAUSE_TYPE, "java.net.ConnectException"));

    Plain plain = new Plain(409, "ORDER_NOT_OPEN", "The order is cancelled.", Map.of());
    assertThat(plain.origin()).isNull();
    assertThat(plain.cause()).isNull();
    assertThat(plain.reported()).isFalse();
    assertThat(ErrorLog.fields(plain).keySet()).containsExactly(ErrorLog.ERROR, ErrorLog.TYPE, ErrorLog.CODE);
  }

  @Test
  void aLineCarriesTheFieldsAndTheThrowable() {
    String logged;
    try (LogCapture capture = LogCapture.start()) {
      ErrorLog.add(LOG.atError(), new RuntimeException("nightly import", ImportException.of("rates.csv")))
          .log("import of {} failed", "rates.csv");
      logged = capture.text();
    }
    List<String> line = logged.lines().filter(l -> l.contains("import of rates.csv failed")).toList();
    assertThat(line).isNotEmpty();
    assertThat(line.get(0))
        .contains("ERROR")
        .contains("error=nightly import: import of rates.csv failed")
        .contains("error_type=" + ImportException.class.getName())
        .contains("error_code=IMPORT_FAILED")
        .contains("error_origin=core.ErrorLogTest.aLineCarriesTheFieldsAndTheThrowable (ErrorLogTest.java:")
        .endsWith("import of rates.csv failed");
    // the throwable is still given to the backend, which prints the stack trace
    assertThat(logged).contains("java.lang.RuntimeException: nightly import").contains("Caused by: ");
  }
}
