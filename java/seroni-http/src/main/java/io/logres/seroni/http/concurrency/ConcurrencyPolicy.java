package io.logres.seroni.http.concurrency;

import java.time.Duration;

/**
 * A concurrency limiter's numbers (resilience contract, section 2.1).
 *
 * <pre>{@code
 * ConcurrencyLimiter api = ConcurrencyLimiter.create("api", new ConcurrencyPolicy(200, 200, Duration.ofSeconds(1)));
 * }</pre>
 *
 * @param maxConcurrent requests running at once, 1 to 100 000
 * @param maxQueued requests waiting for a permit, 0 to 100 000; 0 means no queue
 * @param maxWait how long a queued request waits, 1 ms to 60 s; not checked and not used when
 *     {@code maxQueued} is 0
 */
public record ConcurrencyPolicy(int maxConcurrent, int maxQueued, Duration maxWait) {

  /** The largest {@code maxConcurrent} and {@code maxQueued}. */
  public static final int MAX_PERMITS = 100_000;

  /** The default {@code maxWait}. */
  public static final Duration DEFAULT_WAIT = Duration.ofSeconds(1);

  private static final Duration MIN_WAIT = Duration.ofMillis(1);
  private static final Duration MAX_WAIT = Duration.ofSeconds(60);

  /** Checks the ranges. */
  public ConcurrencyPolicy {
    if (maxConcurrent < 1 || maxConcurrent > MAX_PERMITS) {
      throw new IllegalArgumentException("maxConcurrent must be 1 to " + MAX_PERMITS + ", was " + maxConcurrent);
    }
    if (maxQueued < 0 || maxQueued > MAX_PERMITS) {
      throw new IllegalArgumentException("maxQueued must be 0 to " + MAX_PERMITS + ", was " + maxQueued);
    }
    if (maxQueued > 0 && (maxWait.compareTo(MIN_WAIT) < 0 || maxWait.compareTo(MAX_WAIT) > 0)) {
      throw new IllegalArgumentException("maxWait must be 1ms to 60s, was " + maxWait);
    }
  }

  /**
   * The defaults for a given number of permits: a queue of the same size, waiting up to 1 s.
   *
   * @param maxConcurrent requests running at once, 1 to 100 000
   * @return the policy
   */
  public static ConcurrencyPolicy of(int maxConcurrent) {
    return new ConcurrencyPolicy(maxConcurrent, maxConcurrent, DEFAULT_WAIT);
  }

  /**
   * A policy with no queue: a request that finds no free permit is answered 503 at once.
   *
   * @param maxConcurrent requests running at once, 1 to 100 000
   * @return the policy
   */
  public static ConcurrencyPolicy withoutQueue(int maxConcurrent) {
    return new ConcurrencyPolicy(maxConcurrent, 0, DEFAULT_WAIT);
  }
}
