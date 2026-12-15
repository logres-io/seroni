package io.logres.seroni.trace;

/** Lower-case hexadecimal, the only form the wire format allows. */
final class Hex {

  private static final char[] DIGITS = "0123456789abcdef".toCharArray();

  private Hex() {}

  /** Sixteen lower-case hexadecimal characters. */
  static String of(long value) {
    char[] out = new char[16];
    for (int i = 15; i >= 0; i--) {
      out[i] = DIGITS[(int) (value & 0xf)];
      value >>>= 4;
    }
    return new String(out);
  }

  /**
   * Reads {@code length} lower-case hexadecimal characters of {@code text} from {@code from}, at
   * most sixteen.
   *
   * @return the value, or -1 when a character is not a lower-case hexadecimal digit; a caller that
   *     reads sixteen characters checks them with {@link #isLower} first, since -1 is a value then
   */
  static long parse(String text, int from, int length) {
    long out = 0;
    for (int i = from; i < from + length; i++) {
      int n = nibble(text.charAt(i));
      if (n < 0) {
        return -1;
      }
      out = out << 4 | n;
    }
    return out;
  }

  /** Whether the characters are all lower-case hexadecimal digits. */
  static boolean isLower(String text, int from, int length) {
    for (int i = from; i < from + length; i++) {
      if (nibble(text.charAt(i)) < 0) {
        return false;
      }
    }
    return true;
  }

  private static int nibble(char c) {
    if (c >= '0' && c <= '9') {
      return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
      return c - 'a' + 10;
    }
    return -1;
  }
}
