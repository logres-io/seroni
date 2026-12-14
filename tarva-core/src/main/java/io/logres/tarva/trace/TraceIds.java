package io.logres.tarva.trace;

import java.nio.ByteBuffer;
import java.security.SecureRandom;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Makes trace and span ids. Safe for concurrent use.
 *
 * <p>The ids are random, not secret: the generator is xoshiro256** with a state seeded from the
 * system's secure random source, or from a given seed in tests, where the same seed makes the same
 * ids.
 */
public final class TraceIds {

  private final ReentrantLock lock = new ReentrantLock();
  private long s0;
  private long s1;
  private long s2;
  private long s3;

  private TraceIds(long s0, long s1, long s2, long s3) {
    this.s0 = s0;
    this.s1 = s1;
    this.s2 = s2;
    this.s3 = s3;
    if ((s0 | s1 | s2 | s3) == 0) {
      this.s0 = 0x9E3779B97F4A7C15L; // the all-zero state never leaves zero
    }
  }

  /**
   * A generator seeded from the system's secure random source.
   *
   * @return the generator
   */
  public static TraceIds random() {
    byte[] bytes = new byte[32];
    new SecureRandom().nextBytes(bytes);
    ByteBuffer seed = ByteBuffer.wrap(bytes);
    return new TraceIds(seed.getLong(), seed.getLong(), seed.getLong(), seed.getLong());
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
    return new TraceIds(state[0], state[1], state[2], state[3]);
  }

  /**
   * A new trace id.
   *
   * @return an id that is not all zero
   */
  public TraceId traceId() {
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
