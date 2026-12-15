package io.logres.seroni.context;

import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;

/**
 * Follows a request into logs, jobs and events.
 *
 * @param value the identifier text, never blank
 */
public record CorrelationId(String value) {
  /** Rejects blank values. */
  public CorrelationId {
    if (value.isBlank()) {
      throw new IllegalArgumentException("CorrelationId must not be blank");
    }
  }

  /**
   * Generates a new random identifier (UUID v4) using lock-free {@link ThreadLocalRandom}.
   * Correlation ids are random request identifiers, not cryptographic secrets.
   *
   * @return a fresh correlation id
   */
  public static CorrelationId generate() {
    ThreadLocalRandom rng = ThreadLocalRandom.current();
    long msb = (rng.nextLong() & 0xFFFFFFFFFFFF0FFFL) | 0x0000000000004000L;
    long lsb = (rng.nextLong() & 0x3FFFFFFFFFFFFFFFL) | 0x8000000000000000L;
    return new CorrelationId(new UUID(msb, lsb).toString());
  }

  @Override
  public String toString() {
    return value;
  }
}
