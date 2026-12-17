package io.logres.seroni.http;

import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * How a typed operation answered an in-process call ({@link OperationCalls#call}).
 *
 * @param status the HTTP status
 * @param headers the response headers, in the order the response has them
 * @param body the response body; empty when {@code tooLarge}, and for an answer without a body
 * @param tooLarge true when the body was larger than {@link OperationCall#maxResponseBytes()} and
 *     was dropped. The operation ran all the same
 */
@SuppressWarnings("ArrayRecordComponent")
public record OperationResult(int status, List<Response.Header> headers, byte[] body, boolean tooLarge) {

  /** Copies the headers; the body is not copied. */
  public OperationResult {
    headers = List.copyOf(headers);
  }

  /**
   * The first value of a response header.
   *
   * @param name the name, case-insensitive
   * @return the value, or null
   */
  public @Nullable String header(String name) {
    for (Response.Header h : headers) {
      if (h.name().equalsIgnoreCase(name)) {
        return h.value();
      }
    }
    return null;
  }
}
