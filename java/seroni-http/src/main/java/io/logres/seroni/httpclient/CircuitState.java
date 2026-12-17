package io.logres.seroni.httpclient;

/** The state of a service's circuit breaker (resilience contract, section 1.1). */
public enum CircuitState {
  /** Attempts are admitted and their outcomes recorded. */
  CLOSED,
  /** Attempts are refused without contacting the service until the open period ends. */
  OPEN,
  /** A limited number of probes are admitted; the rest are refused. */
  HALF_OPEN
}
