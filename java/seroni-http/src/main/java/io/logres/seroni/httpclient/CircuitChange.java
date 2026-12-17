package io.logres.seroni.httpclient;

import java.time.Duration;

/**
 * A state change of a circuit breaker, as told to a {@link CircuitObserver}.
 *
 * @param service the service's name
 * @param from the state before
 * @param to the state after
 * @param attempts the attempts in the window when the breaker opened from a closed state (within
 *     {@code windowAge}); zero for every other change, including a re-open after a failed probe
 *     (its window was cleared on the earlier open)
 * @param failures the failures among those attempts; zero for every other change
 * @param openFor the open period when the breaker opened; {@link Duration#ZERO} otherwise
 * @param reset true for a change made by {@link Circuit#reset()}
 */
public record CircuitChange(
    String service, CircuitState from, CircuitState to, int attempts, int failures, Duration openFor, boolean reset) {}
