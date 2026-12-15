package io.logres.seroni.http;

import io.logres.seroni.core.ErrorFields;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.core.ErrorOrigin;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Thrown by handlers (or a {@link ContextResolver}) to answer with the error envelope. The
 * error-mapping middleware turns it into a response.
 *
 * <p>It records where it was made ({@link #origin()}), for the log and never for the caller (http
 * contract, section 5). It has no stack trace, so the origin is what says where it came from.
 */
public class HttpException extends RuntimeException implements ErrorFields {

  private static final long serialVersionUID = 1L;

  private final int status;
  private final String code;
  private final transient Map<String, String> details;
  private final transient @Nullable ErrorOrigin origin;

  /**
   * Creates the exception.
   *
   * @param status the HTTP status
   * @param code the {@code error} value of the envelope
   * @param message the {@code message} value; safe to show a caller
   * @param details the {@code details} value; keeps its order; omitted from the envelope if empty
   */
  public HttpException(int status, String code, String message, Map<String, String> details) {
    super(message, null, false, false);
    this.status = status;
    this.code = code;
    this.details = Collections.unmodifiableMap(new LinkedHashMap<>(details));
    this.origin = ErrorOrigin.outside(HttpException.class);
  }

  /**
   * Creates the exception without details.
   *
   * @param status the HTTP status
   * @param code the {@code error} value of the envelope
   * @param message the {@code message} value; safe to show a caller
   */
  public HttpException(int status, String code, String message) {
    this(status, code, message, Map.of());
  }

  /**
   * The HTTP status.
   *
   * @return the status
   */
  public int status() {
    return status;
  }

  /**
   * The envelope's error code.
   *
   * @return the code
   */
  public String code() {
    return code;
  }

  /**
   * The envelope's details.
   *
   * @return the details, possibly empty
   */
  public Map<String, String> details() {
    return details;
  }

  /**
   * Where the exception was made: the method that called the constructor of this class or of a
   * subclass, or a factory of one.
   *
   * @return the origin, or null when it could not be read
   */
  public @Nullable ErrorOrigin origin() {
    return origin;
  }

  /**
   * The fields an HTTP exception adds to a log line: {@code error_code} and, when it has one,
   * {@code error_origin}. The message and the details are for the caller and are not repeated.
   *
   * @return the fields
   */
  @Override
  public Map<String, String> errorFields() {
    Map<String, String> fields = new LinkedHashMap<>();
    fields.put(ErrorLog.CODE, code);
    if (origin != null) {
      fields.put(ErrorLog.ORIGIN, origin.toString());
    }
    return fields;
  }

  /**
   * The envelope response for this exception.
   *
   * @return the response
   */
  public Response toResponse() {
    return HttpErrors.made(status, code, getMessage() == null ? "" : getMessage(), details, origin);
  }
}
