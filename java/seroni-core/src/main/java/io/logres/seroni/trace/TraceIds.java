package io.logres.seroni.trace;

import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Makes trace and span ids. Safe for concurrent use.
 *
 * <p>The ids are random, not secret: unseeded generators use lock-free {@link ThreadLocalRandom},
 * while {@link #seeded(long)} uses a deterministic xoshiro256** stream for tests.
 */
public final class TraceIds {

  private final boolean seeded;
  private final ReentrantLock lock = new ReentrantLock();
  private long s0;
  private long s1;
  private long s2;
  private long s3;

  private TraceIds(boolean seeded, long s0, long s1, long s2, long s3) {
    this.seeded = seeded;
    this.s0 = s0;
    this.s1 = s1;
    this.s2 = s2;
    this.s3 = s3;
    if (seeded && (s0 | s1 | s2 | s3) == 0) {
      this.s0 = 0x9E3779B97F4A7C15L; // the all-zero state never leaves zero
    }
  }

  /**
   * A lock-free generator backed by {@link ThreadLocalRandom}.
   *
   * @return the generator
   */
  public static TraceIds random() {
    return new TraceIds(false, 0, 0, 0, 0);
  }

  /**
   * A generator that makes the same ids for the same seed, for tests.
   *
   * @param seed any number
   * @return the generator
   */
  public static TraceIds seeded(long seed) {
    // SplitMix64 spreads one number over the state, as the xoshiro authors recommend
    long[] state = new long[4];
    long x = seed;
    for (int i = 0; i < 4; i++) {
      x += 0x9E3779B97F4A7C15L;
      long z = x;
      z = (z ^ (z >>> 30)) * 0xBF58476D1CE4E5B9L;
      z = (z ^ (z >>> 27)) * 0x94D049BB133111EBL;
      state[i] = z ^ (z >>> 31);
    }
    return new TraceIds(true, state[0], state[1], state[2], state[3]);
  }

  /**
   * A new trace id.
   *
   * @return an id that is not all zero
   */
  public TraceId traceId() {
    if (!seeded) {
      ThreadLocalRandom rng = ThreadLocalRandom.current();
      long high = rng.nextLong();
      long low = rng.nextLong();
      while (high == 0 && low == 0) {
        low = rng.nextLong();
      }
      return new TraceId(high, low);
    }
    lock.lock();
    try {
      long high = next();
      long low = next();
      while (high == 0 && low == 0) {
        low = next();
      }
      return new TraceId(high, low);
    } finally {
      lock.unlock();
    }
  }

  /**
   * A new span id.
   *
   * @return an id that is not all zero
   */
  public SpanId spanId() {
    if (!seeded) {
      ThreadLocalRandom rng = ThreadLocalRandom.current();
      long value = rng.nextLong();
      while (value == 0) {
        value = rng.nextLong();
      }
      return new SpanId(value);
    }
    lock.lock();
    try {
      long value = next();
      while (value == 0) {
        value = next();
      }
      return new SpanId(value);
    } finally {
      lock.unlock();
    }
  }

  private long next() {
    long result = Long.rotateLeft(s1 * 5, 7) * 9;
    long t = s1 << 17;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = Long.rotateLeft(s3, 45);
    return result;
  }
}
