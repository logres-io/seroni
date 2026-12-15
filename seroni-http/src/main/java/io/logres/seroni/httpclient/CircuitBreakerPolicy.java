package io.logres.seroni.httpclient;

import java.time.Duration;
import java.util.Set;
import java.util.TreeSet;
import org.jspecify.annotations.Nullable;

/**
 * When a service's circuit breaker opens and closes (resilience contract, section 1.2).
 * {@link #defaults()} is the contract's table; {@link #none()} turns the breaker off. A value out
 * of range is an {@link IllegalArgumentException} when the policy is built.
 *
 * <pre>{@code
 * CircuitBreakerPolicy policy = CircuitBreakerPolicy.builder().minimumAttempts(20).windowSize(100).build();
 * }</pre>
 *
 * @param failureRateThreshold trip when this share of the window's attempts failed, 1 to 100 percent
 * @param minimumAttempts never trip on fewer attempts in the window, 1 to 1000
 * @param windowSize the window keeps the last this-many outcomes, {@code minimumAttempts} to 1000
 * @param windowAge outcomes older than this are ignored, 1 s to 1 h
 * @param openDuration the first open period, 100 ms to 1 h
 * @param maxOpenDuration the open period doubles on each re-open without a close in between, up to
 *     this: {@code openDuration} to 1 h
 * @param halfOpenProbes probes in flight at once while half-open, 1 to 100
 * @param successesToClose probe successes (in a row) that close the breaker, 1 to 100
 * @param failureStatuses response statuses that count as failures, each 500 to 599
 * @param enabled false for {@link #none()}; the other values are then not used
 */
public record CircuitBreakerPolicy(
    int failureRateThreshold,
    int minimumAttempts,
    int windowSize,
    Duration windowAge,
    Duration openDuration,
    Duration maxOpenDuration,
    int halfOpenProbes,
    int successesToClose,
    Set<Integer> failureStatuses,
    boolean enabled) {

  private static final Duration HOUR = Duration.ofHours(1);

  private static final CircuitBreakerPolicy DEFAULTS =
      new CircuitBreakerPolicy(
          50,
          10,
          50,
          Duration.ofSeconds(60),
          Duration.ofSeconds(10),
          Duration.ofMinutes(2),
          1,
          3,
          Set.of(500, 502, 503, 504),
          true);

  private static final CircuitBreakerPolicy NONE = off();

  /** What {@link ServiceOptions} holds until a policy is set, so an adapter can tell "unset" from "none". */
  static final CircuitBreakerPolicy UNSET = off();

  /** Checks the ranges (of an enabled policy) and copies the set. */
  public CircuitBreakerPolicy {
    failureStatuses = Set.copyOf(failureStatuses);
    if (enabled) {
      check(failureRateThreshold >= 1 && failureRateThreshold <= 100, "failureRateThreshold must be 1 to 100, was " + failureRateThreshold);
      check(minimumAttempts >= 1 && minimumAttempts <= 1000, "minimumAttempts must be 1 to 1000, was " + minimumAttempts);
      check(
          windowSize >= minimumAttempts && windowSize <= 1000,
          "windowSize must be minimumAttempts (" + minimumAttempts + ") to 1000, was " + windowSize);
      check(
          windowAge.compareTo(Duration.ofSeconds(1)) >= 0 && windowAge.compareTo(HOUR) <= 0,
          "windowAge must be 1s to 1h, was " + windowAge);
      check(
          openDuration.compareTo(Duration.ofMillis(100)) >= 0 && openDuration.compareTo(HOUR) <= 0,
          "openDuration must be 100ms to 1h, was " + openDuration);
      check(
          maxOpenDuration.compareTo(openDuration) >= 0 && maxOpenDuration.compareTo(HOUR) <= 0,
          "maxOpenDuration must be openDuration (" + openDuration + ") to 1h, was " + maxOpenDuration);
      check(halfOpenProbes >= 1 && halfOpenProbes <= 100, "halfOpenProbes must be 1 to 100, was " + halfOpenProbes);
      check(successesToClose >= 1 && successesToClose <= 100, "successesToClose must be 1 to 100, was " + successesToClose);
      for (int status : failureStatuses) {
        check(status >= 500 && status <= 599, "failureStatuses must be 500 to 599, was " + status);
      }
    }
  }

  private static void check(boolean ok, String message) {
    if (!ok) {
      throw new IllegalArgumentException("circuit breaker " + message);
    }
  }

  private static CircuitBreakerPolicy off() {
    return new CircuitBreakerPolicy(
        50, 10, 50, Duration.ofSeconds(60), Duration.ofSeconds(10), Duration.ofMinutes(2), 1, 3, Set.of(500, 502, 503, 504), false);
  }

  /**
   * The contract's defaults: 50% of at least 10 attempts of the last 50 within 60 s, open for 10 s
   * doubling to 2 min, one probe at a time, three successes to close, on 500, 502, 503 and 504.
   *
   * @return the policy
   */
  public static CircuitBreakerPolicy defaults() {
    return DEFAULTS;
  }

  /**
   * No breaker: every attempt is admitted, nothing is recorded. The default of the library's
   * {@link ServiceOptions}.
   *
   * @return the policy
   */
  public static CircuitBreakerPolicy none() {
    return NONE;
  }

  /**
   * Starts a builder holding {@link #defaults()}.
   *
   * @return the builder
   */
  public static Builder builder() {
    return new Builder();
  }

  /** Builds a {@link CircuitBreakerPolicy} from the defaults. */
  public static final class Builder {
    private int failureRateThreshold = DEFAULTS.failureRateThreshold;
    private int minimumAttempts = DEFAULTS.minimumAttempts;
    private int windowSize = DEFAULTS.windowSize;
    private Duration windowAge = DEFAULTS.windowAge;
    private Duration openDuration = DEFAULTS.openDuration;
    private Duration maxOpenDuration = DEFAULTS.maxOpenDuration;
    private int halfOpenProbes = DEFAULTS.halfOpenProbes;
    private int successesToClose = DEFAULTS.successesToClose;
    private Set<Integer> failureStatuses = DEFAULTS.failureStatuses;

    private Builder() {}

    /**
     * Sets the failure share that trips the breaker.
     *
     * @param value 1 to 100 (percent)
     * @return this builder
     */
    public Builder failureRateThreshold(int value) {
      this.failureRateThreshold = value;
      return this;
    }

    /**
     * Sets the fewest attempts in the window the breaker judges.
     *
     * @param value 1 to 1000
     * @return this builder
     */
    public Builder minimumAttempts(int value) {
      this.minimumAttempts = value;
      return this;
    }

    /**
     * Sets how many outcomes the window keeps.
     *
     * @param value {@code minimumAttempts} to 1000
     * @return this builder
     */
    public Builder windowSize(int value) {
      this.windowSize = value;
      return this;
    }

    /**
     * Sets the age after which an outcome is ignored.
     *
     * @param value 1 s to 1 h
     * @return this builder
     */
    public Builder windowAge(Duration value) {
      this.windowAge = value;
      return this;
    }

    /**
     * Sets the first open period.
     *
     * @param value 100 ms to 1 h
     * @return this builder
     */
    public Builder openDuration(Duration value) {
      this.openDuration = value;
      return this;
    }

    /**
     * Sets the cap of the doubling open period.
     *
     * @param value {@code openDuration} to 1 h
     * @return this builder
     */
    public Builder maxOpenDuration(Duration value) {
      this.maxOpenDuration = value;
      return this;
    }

    /**
     * Sets the probes in flight at once while half-open.
     *
     * @param value 1 to 100
     * @return this builder
     */
    public Builder halfOpenProbes(int value) {
      this.halfOpenProbes = value;
      return this;
    }

    /**
     * Sets the probe successes that close the breaker.
     *
     * @param value 1 to 100
     * @return this builder
     */
    public Builder successesToClose(int value) {
      this.successesToClose = value;
      return this;
    }

    /**
     * Sets the response statuses that count as failures.
     *
     * @param value statuses, each 500 to 599
     * @return this builder
     */
    public Builder failureStatuses(Set<Integer> value) {
      this.failureStatuses = value;
      return this;
    }

    /**
     * Builds and checks the policy.
     *
     * @return the policy
     * @throws IllegalArgumentException for a value out of range
     */
    public CircuitBreakerPolicy build() {
      return new CircuitBreakerPolicy(
          failureRateThreshold,
          minimumAttempts,
          windowSize,
          windowAge,
          openDuration,
          maxOpenDuration,
          halfOpenProbes,
          successesToClose,
          new TreeSet<>(failureStatuses),
          true);
    }
  }

  /** How an admitted attempt ended (section 1.3). */
  enum Outcome {
    SUCCESS,
    FAILURE,
    NEUTRAL
  }

  /**
   * Maps an attempt's result to its outcome (section 1.3).
   *
   * @param status the response status, or 0 when there was no response
   * @param failure the failure kind when there was no response, else null
   */
  Outcome classify(int status, HttpClientException.@Nullable Kind failure) {
    if (failure != null) {
      return switch (failure) {
        case CONNECT, TIMEOUT, IO -> Outcome.FAILURE;
        case INTERRUPTED -> Outcome.NEUTRAL;
        // RESPONSE_TOO_LARGE: the service answered. The others never reach an exchange's record.
        case RESPONSE_TOO_LARGE, DECODE, AUTH, CIRCUIT_OPEN -> Outcome.SUCCESS;
      };
    }
    if (status == 429) {
      return Outcome.NEUTRAL;
    }
    return failureStatuses.contains(status) ? Outcome.FAILURE : Outcome.SUCCESS;
  }

  /** The outcome of an attempt that found the engine closed: the caller's programming error, not the service's. */
  static Outcome classifyEngineClosed() {
    return Outcome.NEUTRAL;
  }

  boolean isUnset() {
    return this == UNSET;
  }
}
