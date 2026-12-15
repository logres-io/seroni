package io.logres.seroni.usecase;

import com.fasterxml.jackson.annotation.JsonIgnore;
import io.logres.seroni.core.ErrorFields;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.core.ErrorOrigin;
import io.logres.seroni.core.ServiceError;
import java.util.Map;
import java.util.Objects;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * Why a use case did not commit.
 *
 * <p>The first four components are the error a caller sees, and they alone decide whether two
 * errors are equal. The last three are for the log and never reach a caller (write-path contract,
 * section 5): where the error was made, what went wrong underneath, and whether the runner already
 * logged it. They are not part of the message, the details, the HTTP envelope, {@link
 * #equals(Object)}, {@link #hashCode()} or {@link #toString()}, and an error written as JSON
 * leaves them out.
 *
 * @param kind the kind, which fixes the HTTP status
 * @param code an {@code UPPER_SNAKE} code
 * @param message safe to show a caller; never carries the text of an internal cause
 * @param details extra string values, for example the violated constraint
 * @param origin where the error was made (the method that called the constructor or a factory), or
 *     null for an {@code INTERNAL} the runner made from a failed step, whose code names the step
 * @param cause what went wrong underneath ({@link #withCause}), or null
 * @param reported whether the runner already logged this failure at ERROR; the runner sets it
 */
public record UseCaseError(
    ErrorKind kind,
    String code,
    String message,
    Map<String, String> details,
    @JsonIgnore @Nullable ErrorOrigin origin,
    @JsonIgnore @Nullable Throwable cause,
    @JsonIgnore boolean reported)
    implements ServiceError, ErrorFields {

  /** Standard conflict code returned on optimistic-locking version mismatches (HTTP 409). */
  public static final String STALE_AGGREGATE = "STALE_AGGREGATE";

  private static final Pattern CODE = Pattern.compile("[A-Z][A-Z0-9_]*");

  /** Validates the code and copies the details. */
  public UseCaseError {
    if (!CODE.matcher(code).matches()) {
      throw new IllegalArgumentException("error code must be UPPER_SNAKE: " + code);
    }
    details = Map.copyOf(details);
  }

  /**
   * An error made here: its origin is the method that calls this constructor, it has no cause and
   * it is not reported.
   *
   * @param kind the kind
   * @param code an {@code UPPER_SNAKE} code
   * @param message the message for the caller
   * @param details extra string values
   */
  public UseCaseError(ErrorKind kind, String code, String message, Map<String, String> details) {
    this(kind, code, message, details, ErrorOrigin.outside(UseCaseError.class), null, false);
  }

  /**
   * The HTTP status of this error's kind.
   *
   * @return the status code
   */
  @Override
  public int httpStatus() {
    return kind.httpStatus();
  }

  /**
   * A copy with details.
   *
   * @param extra the details
   * @return the new error
   */
  public UseCaseError withDetails(Map<String, String> extra) {
    return new UseCaseError(kind, code, message, extra, origin, cause, reported);
  }

  /**
   * A copy that carries a cause: what went wrong underneath, for the log. The cause is never part
   * of the message, the details or the HTTP envelope, so it may name what a caller must not see.
   *
   * <pre>{@code
   * return Decision.reject(UseCaseError.internal("RATES_UNAVAILABLE").withCause(e));
   * }</pre>
   *
   * @param failure the cause; null changes nothing
   * @return the new error, or this one for null
   */
  public UseCaseError withCause(@Nullable Throwable failure) {
    if (failure == null) {
      return this;
    }
    return new UseCaseError(kind, code, message, details, origin, failure, reported);
  }

  /** A copy the runner has logged, so the place that answers it does not log it again. */
  UseCaseError asReported() {
    return reported ? this : new UseCaseError(kind, code, message, details, origin, cause, true);
  }

  /**
   * An {@link ErrorKind#INTERNAL} error the runner makes from a failed step. It has no origin: its
   * code is the step, which says where the runner was.
   *
   * @param step the step, the error's code
   * @param cause what failed, or null
   * @param reported whether the runner logged it
   */
  static UseCaseError ofStep(String step, @Nullable Throwable cause, boolean reported) {
    return new UseCaseError(ErrorKind.INTERNAL, step, internalMessage(step), Map.of(), null, cause, reported);
  }

  private static String internalMessage(String code) {
    return "The operation could not be completed (" + code + ").";
  }

  /**
   * The field a use-case error adds to a log line: {@code error_kind}. {@link ErrorLog} adds the
   * code, the origin and the cause of any {@link ServiceError}.
   *
   * @return the kind under {@link ErrorLog#KIND}
   */
  @Override
  public Map<String, String> errorFields() {
    return Map.of(ErrorLog.KIND, kind.name());
  }

  /**
   * Whether the other is a use-case error a caller could not tell from this one: the same kind,
   * code, message and details. Where the two were made, their causes and whether they were logged
   * do not count.
   *
   * @param other the other object
   * @return true when they are the same error for a caller
   */
  @Override
  public boolean equals(@Nullable Object other) {
    return other instanceof UseCaseError that
        && kind == that.kind
        && code.equals(that.code)
        && message.equals(that.message)
        && details.equals(that.details);
  }

  /**
   * A hash of the kind, the code, the message and the details.
   *
   * @return the hash
   */
  @Override
  public int hashCode() {
    return Objects.hash(kind, code, message, details);
  }

  /**
   * The error as a caller sees it. The cause is left out: it may name what must not be shown.
   *
   * @return {@code UseCaseError[kind=..., code=..., message=..., details=...]}
   */
  @Override
  public String toString() {
    return "UseCaseError[kind=" + kind + ", code=" + code + ", message=" + message + ", details=" + details + "]";
  }

  /**
   * A {@link ErrorKind#VALIDATION} error.
   *
   * @param code the code
   * @param message the message for the caller
   * @return the error
   */
  public static UseCaseError validation(String code, String message) {
    return new UseCaseError(ErrorKind.VALIDATION, code, message, Map.of());
  }

  /**
   * An {@link ErrorKind#AUTHORIZATION} error.
   *
   * @param code the code
   * @param message the message for the caller
   * @return the error
   */
  public static UseCaseError authorization(String code, String message) {
    return new UseCaseError(ErrorKind.AUTHORIZATION, code, message, Map.of());
  }

  /**
   * A {@link ErrorKind#NOT_FOUND} error.
   *
   * @param code the code
   * @param message the message for the caller
   * @return the error
   */
  public static UseCaseError notFound(String code, String message) {
    return new UseCaseError(ErrorKind.NOT_FOUND, code, message, Map.of());
  }

  /**
   * A {@link ErrorKind#CONFLICT} error.
   *
   * @param code the code
   * @param message the message for the caller
   * @return the error
   */
  public static UseCaseError conflict(String code, String message) {
    return new UseCaseError(ErrorKind.CONFLICT, code, message, Map.of());
  }

  /**
   * A {@link ErrorKind#CONFLICT} error with code {@link #STALE_AGGREGATE} when a caller's expected
   * version does not match the aggregate's current version ({@code 0} when the record does not
   * exist yet).
   *
   * @param expected the version the caller expected
   * @param current the stored version, or {@code 0} when absent
   * @return the conflict error
   */
  public static UseCaseError staleAggregate(long expected, long current) {
    String message =
        current == 0
            ? "The record does not exist yet (expected version " + expected + ")."
            : "The record changed since version "
                + expected
                + " (current version is "
                + current
                + "); reload and try again.";
    return new UseCaseError(
        ErrorKind.CONFLICT,
        STALE_AGGREGATE,
        message,
        Map.of("expected", Long.toString(expected), "current", Long.toString(current)));
  }

  /**
   * A {@link ErrorKind#BUSINESS_RULE} error.
   *
   * @param code the code
   * @param message the message for the caller
   * @return the error
   */
  public static UseCaseError businessRule(String code, String message) {
    return new UseCaseError(ErrorKind.BUSINESS_RULE, code, message, Map.of());
  }

  /**
   * An {@link ErrorKind#INTERNAL} error. The message is fixed text naming the code. Give it what
   * went wrong with {@link #withCause}: the runner logs the cause, and it never reaches the
   * message.
   *
   * @param code the code
   * @return the error
   */
  public static UseCaseError internal(String code) {
    return new UseCaseError(ErrorKind.INTERNAL, code, internalMessage(code), Map.of());
  }
}
