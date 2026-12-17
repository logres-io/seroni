package io.logres.seroni.httpclient;

import org.jspecify.annotations.Nullable;

/**
 * A service's circuit breaker as seen by an operator or a test ({@link ServiceClient#circuit()}).
 * With no breaker (the library's default) it is always {@link CircuitState#CLOSED} and {@link
 * #reset()} does nothing.
 */
public final class Circuit {

  private final @Nullable CircuitBreaker breaker;

  Circuit(@Nullable CircuitBreaker breaker) {
    this.breaker = breaker;
  }

  /**
   * Whether the service has a breaker (its policy is not {@link CircuitBreakerPolicy#none()}).
   *
   * @return true when there is a breaker
   */
  public boolean enabled() {
    return breaker != null;
  }

  /**
   * The breaker's state. An open breaker stays {@code OPEN} until the next attempt finds its open
   * period over (the move to {@code HALF_OPEN} happens when an attempt asks).
   *
   * @return the state
   */
  public CircuitState state() {
    CircuitBreaker b = breaker;
    return b == null ? CircuitState.CLOSED : b.state();
  }

  /**
   * Returns the breaker to {@code CLOSED} with its window and open count cleared and a new
   * generation, so a permit issued before is ignored. For operators and tests; nothing in the
   * framework calls it.
   */
  public void reset() {
    CircuitBreaker b = breaker;
    if (b != null) {
      b.reset();
    }
  }
}
