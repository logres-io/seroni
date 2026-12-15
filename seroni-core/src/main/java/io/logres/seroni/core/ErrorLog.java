package io.logres.seroni.core;

import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import java.io.UncheckedIOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletionException;
import java.util.concurrent.ExecutionException;
import java.util.function.Supplier;
import org.jspecify.annotations.Nullable;
import org.slf4j.Marker;
import org.slf4j.spi.LoggingEventBuilder;

/**
 * Describes an error on a log line (tracing contract, section 9 rule 7): its text, the type that
 * failed, and the fields the error itself offers, such as a code, a kind, where it was made and
 * its cause. The framework uses it wherever it logs a failure, so a failed request, use case,
 * delivery and loop run read the same; an application uses it for its own lines:
 *
 * <pre>{@code
 * ErrorLog.add(LOG.atError(), failure).log("import of {} failed", file);
 * }</pre>
 *
 * <p>The fields are SLF4J key-value pairs, so the logging backend decides how they are written: a
 * JSON encoder writes them as fields, Logback's pattern needs {@code %kvp}, and a backend that
 * knows nothing of them (slf4j-simple) gets them as {@code key=value} in front of the message.
 */
public final class ErrorLog {

  /** The error's whole text: its message and the messages of its causes. */
  public static final String ERROR = "error";

  /** The class that failed, beneath any exception that only adds context. */
  public static final String TYPE = "error_type";

  /** The error's code, the envelope's {@code error} value. */
  public static final String CODE = "error_code";

  /** A use-case error's kind. */
  public static final String KIND = "error_kind";

  /** Where the error was made ({@link ErrorOrigin#toString()}). */
  public static final String ORIGIN = "error_origin";

  /** The text of a cause the error keeps out of its own message. */
  public static final String CAUSE = "error_cause";

  /** The type of that cause. */
  public static final String CAUSE_TYPE = "error_cause_type";

  private static final int MAX_CAUSE_DEPTH = 20;

  private ErrorLog() {}

  /**
   * Adds a failure to a log line: its {@link #fields(Throwable)}, and the failure itself as the
   * line's throwable, so the backend prints the stack trace as before.
   *
   * @param line the line being built, for example {@code LOG.atError()}
   * @param failure what failed
   * @return the line, to add more to or to {@code log}
   */
  public static LoggingEventBuilder add(LoggingEventBuilder line, Throwable failure) {
    Map<String, String> f = fields(failure);
    return new SpanRecordingBuilder(with(line, f).setCause(failure), f);
  }

  /**
   * Adds an error value to a log line: its {@link #fields(ServiceError)}, and its cause, when it
   * has one, as the line's throwable.
   *
   * @param line the line being built
   * @param error the error
   * @return the line, to add more to or to {@code log}
   */
  public static LoggingEventBuilder add(LoggingEventBuilder line, ServiceError error) {
    Map<String, String> f = fields(error);
    LoggingEventBuilder out = with(line, f);
    Throwable cause = error.cause();
    if (cause != null) {
      out = out.setCause(cause);
    }
    return new SpanRecordingBuilder(out, f);
  }

  /**
   * Records a safe {@code "log"} event on the active span when {@link LoggingEventBuilder#log} is
   * called, carrying only the uninterpolated message template and safe {@code error_*} metadata
   * ({@code error_code}, {@code error_type}, {@code error_kind}, {@code error_origin}) — never
   * interpolated arguments or raw error text.
   */
  private static final class SpanRecordingBuilder implements LoggingEventBuilder {
    private final LoggingEventBuilder delegate;
    private final Map<String, String> fields;

    SpanRecordingBuilder(LoggingEventBuilder delegate, Map<String, String> fields) {
      this.delegate = delegate;
      this.fields = fields;
    }

    private void recordSpanEvent(@Nullable String template) {
      if (Trace.context().isEmpty()) {
        return;
      }
      Span current = Trace.current();
      List<Attr> attrs = new ArrayList<>(6);
      if (template != null && !template.isEmpty()) {
        attrs.add(Attr.string("log.message", template));
      }
      for (String key : List.of(CODE, TYPE, KIND, ORIGIN)) {
        String v = fields.get(key);
        if (v != null && !v.isEmpty()) {
          attrs.add(Attr.string(key, v));
        }
      }
      current.event("log", attrs.toArray(Attr[]::new));
    }

    @Override
    public LoggingEventBuilder setCause(@Nullable Throwable cause) {
      return new SpanRecordingBuilder(delegate.setCause(cause), fields);
    }

    @Override
    public LoggingEventBuilder addMarker(Marker marker) {
      return new SpanRecordingBuilder(delegate.addMarker(marker), fields);
    }

    @Override
    public LoggingEventBuilder addArgument(@Nullable Object p) {
      return new SpanRecordingBuilder(delegate.addArgument(p), fields);
    }

    @Override
    public LoggingEventBuilder addArgument(Supplier<?> objectSupplier) {
      return new SpanRecordingBuilder(delegate.addArgument(objectSupplier), fields);
    }

    @Override
    public LoggingEventBuilder addKeyValue(String key, @Nullable Object value) {
      return new SpanRecordingBuilder(delegate.addKeyValue(key, value), fields);
    }

    @Override
    public LoggingEventBuilder addKeyValue(String key, Supplier<Object> valueSupplier) {
      return new SpanRecordingBuilder(delegate.addKeyValue(key, valueSupplier), fields);
    }

    @Override
    public LoggingEventBuilder setMessage(@Nullable String message) {
      return new SpanRecordingBuilder(delegate.setMessage(message), fields);
    }

    @Override
    public LoggingEventBuilder setMessage(Supplier<String> messageSupplier) {
      return new SpanRecordingBuilder(delegate.setMessage(messageSupplier), fields);
    }

    @Override
    public void log() {
      recordSpanEvent(null);
      delegate.log();
    }

    @Override
    public void log(@Nullable String message) {
      recordSpanEvent(message);
      delegate.log(message);
    }

    @Override
    public void log(@Nullable String message, @Nullable Object arg) {
      recordSpanEvent(message);
      delegate.log(message, arg);
    }

    @Override
    public void log(@Nullable String message, @Nullable Object arg0, @Nullable Object arg1) {
      recordSpanEvent(message);
      delegate.log(message, arg0, arg1);
    }

    @Override
    public void log(@Nullable String message, @Nullable Object... args) {
      recordSpanEvent(message);
      delegate.log(message, args);
    }

    @Override
    public void log(Supplier<String> messageSupplier) {
      recordSpanEvent(null);
      delegate.log(messageSupplier);
    }
  }

  /**
   * The fields that describe a failure: {@link #ERROR} ({@link #text}), {@link #TYPE}
   * ({@link #type}) and the fields of the first {@link ErrorFields} among the failure and its
   * causes.
   *
   * @param failure what failed
   * @return key to value, in the order they are logged
   */
  public static Map<String, String> fields(Throwable failure) {
    Map<String, String> out = new LinkedHashMap<>();
    out.put(ERROR, text(failure));
    out.put(TYPE, type(failure));
    Throwable t = failure;
    for (int depth = 0; t != null && depth < MAX_CAUSE_DEPTH; depth++) {
      if (t instanceof ErrorFields offered) {
        offer(out, offered);
        break;
      }
      t = next(t);
    }
    return out;
  }

  /**
   * The fields that describe an error value: {@link #ERROR} (its message), {@link #TYPE} (its
   * class), the fields it offers when it is an {@link ErrorFields}, {@link #CODE}, {@link #ORIGIN}
   * when it says where it was made, and {@link #CAUSE} and {@link #CAUSE_TYPE} when it carries a
   * cause. The details are not among them.
   *
   * @param error the error
   * @return key to value, in the order they are logged
   */
  public static Map<String, String> fields(ServiceError error) {
    Map<String, String> out = new LinkedHashMap<>();
    out.put(ERROR, error.message());
    out.put(TYPE, error.getClass().getName());
    if (error instanceof ErrorFields offered) {
      offer(out, offered);
    }
    out.put(CODE, error.code());
    ErrorOrigin origin = error.origin();
    if (origin != null) {
      out.put(ORIGIN, origin.toString());
    }
    out.putAll(cause(error.cause()));
    return out;
  }

  /**
   * The fields of a cause an error keeps out of its own text: {@link #CAUSE} and
   * {@link #CAUSE_TYPE}. An {@link ErrorFields} that carries such a cause adds them to its fields.
   *
   * @param cause the cause, or null
   * @return the two fields, or none for null
   */
  public static Map<String, String> cause(@Nullable Throwable cause) {
    Map<String, String> out = new LinkedHashMap<>();
    if (cause != null) {
      out.put(CAUSE, text(cause));
      out.put(CAUSE_TYPE, type(cause));
    }
    return out;
  }

  /**
   * A failure's whole text: its message and the messages of its causes, outermost first, joined
   * with {@code ": "}. An exception without a message contributes its class's simple name; one
   * whose message only repeats its cause (as {@code new RuntimeException(cause)} makes) contributes
   * nothing, and neither does a cause whose text the text so far already holds.
   *
   * @param failure what failed
   * @return the text, never empty
   */
  public static String text(Throwable failure) {
    StringBuilder out = new StringBuilder();
    Throwable t = failure;
    for (int depth = 0; t != null && depth < MAX_CAUSE_DEPTH; depth++) {
      Throwable cause = next(t);
      String message = t.getMessage();
      String part;
      if (message == null || message.isBlank()) {
        part = name(t);
      } else if (cause != null && message.equals(cause.toString())) {
        part = "";
      } else {
        part = message;
      }
      if (!part.isEmpty() && out.indexOf(part) < 0) {
        if (out.length() > 0) {
          out.append(": ");
        }
        out.append(part);
      }
      t = cause;
    }
    return out.length() == 0 ? name(failure) : out.toString();
  }

  /**
   * The class that failed: the first among the failure and its causes that is not only context
   * around another exception, so a database error under {@code new RuntimeException("loading order
   * 7", e)} is named as the database error. Context is an exception that has a cause and whose
   * class is exactly {@link RuntimeException}, {@link Exception}, {@link ExecutionException},
   * {@link CompletionException} or {@link UncheckedIOException}.
   *
   * @param failure what failed
   * @return the class name
   */
  public static String type(Throwable failure) {
    Throwable t = failure;
    for (int depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
      Throwable cause = next(t);
      if (cause == null || !isContext(t.getClass())) {
        break;
      }
      t = cause;
    }
    return t.getClass().getName();
  }

  private static boolean isContext(Class<?> type) {
    return type == RuntimeException.class
        || type == Exception.class
        || type == ExecutionException.class
        || type == CompletionException.class
        || type == UncheckedIOException.class;
  }

  private static @Nullable Throwable next(Throwable t) {
    Throwable cause = t.getCause();
    return cause == t ? null : cause;
  }

  private static String name(Throwable t) {
    String simple = t.getClass().getSimpleName();
    return simple.isEmpty() ? t.getClass().getName() : simple;
  }

  private static void offer(Map<String, String> out, ErrorFields offered) {
    for (Map.Entry<String, String> field : offered.errorFields().entrySet()) {
      String key = field.getKey();
      if (!key.isEmpty() && !key.equals(ERROR) && !key.equals(TYPE)) {
        out.putIfAbsent(key, field.getValue());
      }
    }
  }

  private static LoggingEventBuilder with(LoggingEventBuilder line, Map<String, String> fields) {
    LoggingEventBuilder out = line;
    for (Map.Entry<String, String> field : fields.entrySet()) {
      out = out.addKeyValue(field.getKey(), field.getValue());
    }
    return out;
  }
}
