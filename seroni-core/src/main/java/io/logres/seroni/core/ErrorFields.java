package io.logres.seroni.core;

import java.util.Map;

/**
 * An error that has fields worth their own keys on a log line (tracing contract, section 9 rule
 * 7). {@link ErrorLog} adds them after the error's text and type. A use case's {@code
 * UseCaseError} and the HTTP layer's {@code HttpException} are ones; an application's exception
 * type may be too.
 *
 * <p>The fields must be safe to log: codes, names and ids, never the details of a message or a
 * value a caller sent.
 */
public interface ErrorFields {

  /**
   * The fields, in the order they are logged. A field under {@link ErrorLog#ERROR} or {@link
   * ErrorLog#TYPE} is left out: an error does not replace its own text or type.
   *
   * @return key to value, possibly empty
   */
  Map<String, String> errorFields();
}
