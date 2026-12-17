package io.logres.seroni.trace;

/**
 * Names one trace: 16 bytes, never all zero.
 *
 * @param high the first eight bytes, big-endian
 * @param low the last eight bytes, big-endian
 */
public record TraceId(long high, long low) {

  /** Refuses the all-zero id, which the wire format calls invalid. */
  public TraceId {
    if (high == 0 && low == 0) {
      throw new IllegalArgumentException("a trace id is never all zero");
    }
  }

  /**
   * The id as text.
   *
   * @return 32 lower-case hexadecimal characters
   */
  @Override
  public String toString() {
    return Hex.of(high) + Hex.of(low);
  }
}
