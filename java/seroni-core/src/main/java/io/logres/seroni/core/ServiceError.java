package io.logres.seroni.core;

import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * An expected failure that is safe to show a caller: an HTTP-style status, an {@code UPPER_SNAKE}
 * code, a message and string details.
 *
 * <p>This is the shape the HTTP layer turns into the platform's error envelope
 * ({@code HttpErrors.of(ServiceError)}). It lives in core so that the HTTP modules need not depend
 * on the write path: a use case's {@code UseCaseError} implements it, and so can any other module's
 * error value. Implementations never put the text of an internal cause in {@link #message()}.
 */
public interface ServiceError {

  /**
   * The HTTP status this failure maps to.
   *
   * @return a status code, 400 to 599
   */
  int httpStatus();

  /**
   * The machine-readable code.
   *
   * @return an {@code UPPER_SNAKE} code
   */
  String code();

  /**
   * The message for the caller.
   *
   * @return text safe to show a caller
   */
  String message();

  /**
   * Extra string values, for example the violated constraint.
   *
   * @return the details, possibly empty
   */
  Map<String, String> details();

  /**
   * Where the error was made, for the log (tracing contract, section 9 rule 7). Never part of the
   * message, the details or the HTTP envelope.
   *
   * @return the origin, or null when the error does not record one
   */
  default @Nullable ErrorOrigin origin() {
    return null;
  }

  /**
   * What went wrong underneath, for the log. Never part of the message, the details or the HTTP
   * envelope, so it may name what a caller must not see.
   *
   * @return the cause, or null when there is none
   */
  default @Nullable Throwable cause() {
    return null;
  }

  /**
   * Whether the framework already logged this failure at ERROR (the use-case runner logs every
   * {@code INTERNAL} it returns). The place that answers a failure last, the HTTP error mapping,
   * asks before logging it, so one failure is one ERROR line (tracing contract, section 9 rule 8).
   *
   * @return true when it was logged
   */
  default boolean reported() {
    return false;
  }
}
