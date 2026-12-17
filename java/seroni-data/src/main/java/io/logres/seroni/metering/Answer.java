package io.logres.seroni.metering;

import java.time.Duration;
import java.time.Instant;
import java.util.Optional;
import org.jspecify.annotations.Nullable;

/**
 * What a quota check decided (metering contract section 5): {@link Allowed}, {@link Exceeded} or
 * {@link Unavailable}.
 *
 * <pre>{@code
 * Answer answer = meters.check(context, PAGES_RENDERED, pages, WhenUnavailable.REFUSE);
 * answer.throwIfRefused(); // 429 QUOTA_EXCEEDED or 503 UNAVAILABLE from a route
 * }</pre>
 */
public sealed interface Answer permits Answer.Allowed, Answer.Exceeded, Answer.Unavailable {

  /**
   * Empty when the work may go ahead; otherwise the exception a route throws: a {@link
   * QuotaExceededException} ({@code 429 QUOTA_EXCEEDED} with {@code Retry-After}) for {@link
   * Exceeded}, a {@link QuotaUnavailableException} ({@code 503 UNAVAILABLE}) for {@link Unavailable}.
   *
   * @return the refusal, or empty
   */
  Optional<RuntimeException> refusal();

  /**
   * Throws {@link #refusal()} when there is one.
   *
   * @throws QuotaExceededException for {@link Exceeded}
   * @throws QuotaUnavailableException for {@link Unavailable}
   */
  default void throwIfRefused() {
    Optional<RuntimeException> refusal = refusal();
    if (refusal.isPresent()) {
      throw refusal.get();
    }
  }

  /**
   * A check that lets the work go ahead. It grants nothing: the operation still checks the caller's
   * permission.
   *
   * @param limited true when a quota is set for the client and meter: {@code remaining} (what is left
   *     after this quantity), {@code window} and {@code windowEndsAt} then describe the tightest window
   * @param remaining what is left after this quantity, for a limited answer
   * @param window the tightest window, or null
   * @param windowEndsAt when it ends, or null
   * @param notAsked true when the platform could not be asked and the check was made with {@link
   *     WhenUnavailable#ALLOW}
   * @param cached true when the answer came from the process's cache
   */
  record Allowed(
      boolean limited,
      long remaining,
      @Nullable Window window,
      @Nullable Instant windowEndsAt,
      boolean notAsked,
      boolean cached)
      implements Answer {

    static final Allowed PLAIN = new Allowed(false, 0, null, null, false, false);

    @Override
    public Optional<RuntimeException> refusal() {
      return Optional.empty();
    }
  }

  /**
   * A check that would take the client over a quota: an expected outcome. From a route throw {@link
   * #refusal()} ({@code 429 QUOTA_EXCEEDED}, {@code Retry-After} to the end of the window, the meter
   * in the details); from a dispatch handler or a scheduled job, skip the work or ask to be run again
   * after {@code retryAfter}.
   *
   * @param meter the meter's code
   * @param quota the window's quota
   * @param used the use in the window
   * @param window the window
   * @param windowEndsAt when it ends
   * @param retryAfter the wait from the check to the end of the window
   * @param cached true when the answer came from the process's cache
   */
  record Exceeded(
      String meter,
      long quota,
      long used,
      Window window,
      Instant windowEndsAt,
      Duration retryAfter,
      boolean cached)
      implements Answer {

    @Override
    public Optional<RuntimeException> refusal() {
      return Optional.of(new QuotaExceededException(this));
    }
  }

  /**
   * A check the platform could not answer, made with {@link WhenUnavailable#REFUSE}.
   *
   * @param meter the meter's code
   */
  record Unavailable(String meter) implements Answer {

    @Override
    public Optional<RuntimeException> refusal() {
      return Optional.of(new QuotaUnavailableException(meter));
    }
  }
}
