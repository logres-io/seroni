package io.logres.seroni.workflow;

import java.time.Duration;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/**
 * Error wrappers and failure metadata used by workflow state handlers to control retry delays and
 * permanent compensation transitions.
 */
public final class WorkflowExceptions {

  private WorkflowExceptions() {}

  /** Wraps an error so the engine waits {@code delay} before retrying the state. */
  public static RetryAfterException retryAfter(Duration delay, Throwable cause) {
    return new RetryAfterException(delay, cause);
  }

  /** Marks an error as permanent so the state skips remaining retries and fails or compensates. */
  public static FatalWorkflowException fatal(String code, String message) {
    return new FatalWorkflowException(code, message, null);
  }

  /** Marks an error as permanent with an underlying cause. */
  public static FatalWorkflowException fatal(String code, String message, @Nullable Throwable cause) {
    return new FatalWorkflowException(code, message, cause);
  }

  /** Exception instructing the workflow engine to retry the current state after a specific delay. */
  public static final class RetryAfterException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private final Duration delay;

    public RetryAfterException(Duration delay, Throwable cause) {
      super(Objects.requireNonNull(cause, "cause").getMessage(), cause);
      Objects.requireNonNull(delay, "delay");
      if (delay.isNegative() || delay.isZero()) {
        throw new IllegalArgumentException("retryAfter delay must be positive");
      }
      this.delay = delay;
    }

    public Duration delay() {
      return delay;
    }
  }

  /** Exception indicating a non-retryable failure that skips remaining state attempts. */
  public static final class FatalWorkflowException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private final String code;

    public FatalWorkflowException(String code, String message, @Nullable Throwable cause) {
      super(Objects.requireNonNull(message, "message"), cause);
      if (code.isBlank()) {
        throw new IllegalArgumentException("fatal error code must not be blank");
      }
      this.code = code;
    }

    public String code() {
      return code;
    }
  }

  /**
   * Describes the permanent failure that caused an {@code onPermanentFailure} compensation
   * transition.
   */
  public record LastError(StateName state, String code, String message) {}
}
