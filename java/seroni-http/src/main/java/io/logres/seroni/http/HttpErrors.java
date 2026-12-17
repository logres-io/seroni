package io.logres.seroni.http;

import io.logres.seroni.core.ErrorOrigin;
import io.logres.seroni.core.ServiceError;
import java.util.LinkedHashMap;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Builds the platform's error envelope: {@code {"error": CODE, "message": "...", "details": {}}},
 * with {@code details} omitted when empty.
 *
 * <p>An envelope response also tells the access log its code and where it was made (the method
 * that called this class), which are logged and never sent (http contract, section 5).
 */
public final class HttpErrors {

  private HttpErrors() {}

  /**
   * The response for an expected failure, such as a use case's {@code UseCaseError}: status from
   * {@link ServiceError#httpStatus()}, {@code error} its code, then its message and details.
   *
   * <p>A failure with a status of 500 or more that nobody logged ({@link ServiceError#reported()})
   * is logged once by the error mapping, with its origin and its cause; neither is sent.
   *
   * @param error the failure
   * @return the envelope response
   */
  public static Response of(ServiceError error) {
    return envelope(error.httpStatus(), error.code(), error.message(), error.details())
        .answering(new ErrorNote(error.code(), error.origin(), error));
  }

  /**
   * An envelope response.
   *
   * @param status the HTTP status
   * @param code the error code
   * @param message the message, safe to show a caller
   * @param details extra string values; omitted from the body when empty
   * @return the response
   */
  public static Response error(int status, String code, String message, Map<String, String> details) {
    return made(status, code, message, details, ErrorNote.callerOrigin());
  }

  /** An envelope response for an error made at {@code origin}, which is logged and never sent. */
  static Response made(
      int status, String code, String message, Map<String, String> details, @Nullable ErrorOrigin origin) {
    return envelope(status, code, message, details).answering(new ErrorNote(code, origin, null));
  }

  private static Response envelope(int status, String code, String message, Map<String, String> details) {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("error", code);
    body.put("message", message);
    if (!details.isEmpty()) {
      body.put("details", details);
    }
    return Response.json(status, body);
  }

  /**
   * An envelope response without details.
   *
   * @param status the HTTP status
   * @param code the error code
   * @param message the message
   * @return the response
   */
  public static Response error(int status, String code, String message) {
    return made(status, code, message, Map.of(), ErrorNote.callerOrigin());
  }

  /**
   * A 400 {@code VALIDATION} response.
   *
   * @param message the message
   * @return the response
   */
  public static Response validation(String message) {
    return made(400, "VALIDATION", message, Map.of(), ErrorNote.callerOrigin());
  }

  /**
   * A 401 {@code UNAUTHENTICATED} response.
   *
   * @param message the message
   * @return the response
   */
  public static Response unauthenticated(String message) {
    return made(401, "UNAUTHENTICATED", message, Map.of(), ErrorNote.callerOrigin());
  }

  /**
   * A 403 response.
   *
   * @param code the error code
   * @param message the message
   * @return the response
   */
  public static Response forbidden(String code, String message) {
    return made(403, code, message, Map.of(), ErrorNote.callerOrigin());
  }

  /**
   * A 404 {@code NOT_FOUND} response.
   *
   * @param message the message
   * @return the response
   */
  public static Response notFound(String message) {
    return made(404, "NOT_FOUND", message, Map.of(), ErrorNote.callerOrigin());
  }
}
