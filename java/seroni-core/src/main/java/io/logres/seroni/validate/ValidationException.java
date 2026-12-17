package io.logres.seroni.validate;

import io.logres.seroni.core.ErrorFields;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.core.ErrorOrigin;
import io.logres.seroni.core.ServiceError;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * A request or command failed validation: 400, {@code VALIDATION}, message {@code request is
 * invalid}, {@code details} mapping each failed field path to {@code "<code>: <message>"} (the
 * first error for the field).
 */
public final class ValidationException extends RuntimeException
    implements ServiceError, ErrorFields {

  private static final long serialVersionUID = 1L;
  private static final int STATUS = 400;
  private static final String CODE = "VALIDATION";
  private static final String MESSAGE = "request is invalid";

  private final transient List<FieldError> errors;
  private final transient Map<String, String> details;
  private final transient @Nullable ErrorOrigin origin;

  /**
   * Creates the exception.
   *
   * @param errors every error found, not empty
   */
  public ValidationException(List<FieldError> errors) {
    super(MESSAGE, null, false, false);
    this.errors = List.copyOf(errors);
    this.details = Collections.unmodifiableMap(detailsOf(this.errors));
    this.origin = ErrorOrigin.outside(ValidationException.class);
  }

  /**
   * An exception with one error.
   *
   * @param field the field or parameter name
   * @param code the code
   * @param message the message; must not contain the offending value
   * @return the exception
   */
  public static ValidationException of(String field, String code, String message) {
    return new ValidationException(List.of(new FieldError(field, code, message)));
  }

  /**
   * The HTTP status (400).
   *
   * @return 400
   */
  public int status() {
    return STATUS;
  }

  @Override
  public int httpStatus() {
    return STATUS;
  }

  @Override
  public String code() {
    return CODE;
  }

  @Override
  public String message() {
    return MESSAGE;
  }

  @Override
  public Map<String, String> details() {
    return details;
  }

  @Override
  public @Nullable ErrorOrigin origin() {
    return origin;
  }

  /**
   * Every error found.
   *
   * @return the errors in the order found
   */
  public List<FieldError> errors() {
    return errors;
  }

  @Override
  public Map<String, String> errorFields() {
    Map<String, String> fields = new LinkedHashMap<>();
    fields.put(ErrorLog.CODE, CODE);
    if (origin != null) {
      fields.put(ErrorLog.ORIGIN, origin.toString());
    }
    return fields;
  }

  private static Map<String, String> detailsOf(List<FieldError> errors) {
    Map<String, String> details = new LinkedHashMap<>();
    for (FieldError e : errors) {
      details.putIfAbsent(e.field(), e.code() + ": " + e.message());
    }
    return details;
  }
}
