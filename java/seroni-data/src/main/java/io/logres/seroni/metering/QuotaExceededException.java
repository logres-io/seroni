package io.logres.seroni.metering;

import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Response;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * An {@link Answer.Exceeded} as an HTTP failure (metering contract section 5): {@code 429
 * QUOTA_EXCEEDED} with the meter, the window and its end in the details, and {@code Retry-After} to
 * the end of the window in whole seconds (rounded up, at least 1). Neither the quota nor the use is
 * shown to the caller.
 */
public final class QuotaExceededException extends HttpException {

  private static final long serialVersionUID = 1L;

  /** The error code. */
  public static final String CODE = "QUOTA_EXCEEDED";

  private final transient Answer.Exceeded answer;

  /**
   * Creates the exception.
   *
   * @param answer the exceeded answer
   */
  public QuotaExceededException(Answer.Exceeded answer) {
    super(429, CODE, "The quota for this is used up; try again when its window ends.", details(answer));
    this.answer = answer;
  }

  private static Map<String, String> details(Answer.Exceeded answer) {
    Map<String, String> details = new LinkedHashMap<>();
    details.put("meter", answer.meter());
    details.put("window", answer.window().name());
    details.put("windowEndsAt", answer.windowEndsAt().toString());
    return details;
  }

  /**
   * The answer.
   *
   * @return the exceeded answer
   */
  public Answer.Exceeded answer() {
    return answer;
  }

  /**
   * The wait before trying again.
   *
   * @return the wait to the end of the window
   */
  public Duration retryAfter() {
    return answer.retryAfter();
  }

  /**
   * The envelope, with {@code Retry-After}.
   *
   * @return the response
   */
  @Override
  public Response toResponse() {
    return super.toResponse().header("Retry-After", Long.toString(retryAfterSeconds(answer.retryAfter())));
  }

  /** A wait in whole seconds, rounded up, at least 1. */
  static long retryAfterSeconds(Duration wait) {
    if (!wait.isPositive()) {
      return 1;
    }
    return Math.max(1, (wait.toNanos() + 999_999_999L) / 1_000_000_000L);
  }
}
