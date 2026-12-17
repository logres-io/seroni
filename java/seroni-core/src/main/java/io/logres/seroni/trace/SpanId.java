package io.logres.seroni.trace;

/**
 * Names one span: 8 bytes, never all zero.
 *
 * @param value the eight bytes, big-endian
 */
public record SpanId(long value) {

  /** Refuses the all-zero id, which the wire format calls invalid. */
  public SpanId {
    if (value == 0) {
      throw new IllegalArgumentException("a span id is never all zero");
    }
  }

  /**
   * The id as text.
   *
   * @return 16 lower-case hexadecimal characters
   */
  @Override
  public String toString() {
    return Hex.of(value);
  }
}
