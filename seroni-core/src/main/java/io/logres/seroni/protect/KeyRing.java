package io.logres.seroni.protect;

import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Optional;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * What a client's secret holds (data-protection contract sections 4 and 8): the key ring {@code
 * <kid>:<base64url of 32 bytes>[,...]}, the current key first, or the marker {@code erased:<instant>}
 * of a destroyed key; and the canonical base64url both use. Every rule here is part of the bytes a Go
 * replica reads; {@code conformance/protect/keyrings.json} pins them.
 */
final class KeyRing {

  /** The most keys a ring may hold. */
  static final int MAX_KEYS = 16;

  /** The length of a ring key and of every key derived from it, in bytes. */
  static final int KEY_LENGTH = 32;

  private static final int MAX_KID_LENGTH = 16;
  private static final String MARKER_PREFIX = "erased:";
  /** The one key id no ring may use: a ring that began with it would read as a marker. */
  private static final String MARKER_KID = "erased";

  private static final Pattern MARKER_INSTANT = Pattern.compile("\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z");
  private static final DateTimeFormatter MARKER_FORMAT =
      DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss'Z'").withZone(ZoneOffset.UTC);

  private static final Base64.Encoder ENCODER = Base64.getUrlEncoder().withoutPadding();
  private static final Base64.Decoder DECODER = Base64.getUrlDecoder();

  /**
   * The marker of a destroyed key.
   *
   * @param at the instant it carries, or null when what follows the prefix is not exactly {@code
   *     YYYY-MM-DDTHH:MM:SSZ} (the client is erased all the same)
   */
  record Marker(@Nullable Instant at) {}

  private KeyRing() {}

  /**
   * Removes the white space a secret store or an operator leaves around a secret's text or an entry
   * of it: spaces, tabs, carriage returns and line feeds, and nothing else.
   */
  static String trim(String s) {
    int start = 0;
    int end = s.length();
    while (start < end && isSpace(s.charAt(start))) {
      start++;
    }
    while (end > start && isSpace(s.charAt(end - 1))) {
      end--;
    }
    return s.substring(start, end);
  }

  private static boolean isSpace(char c) {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
  }

  /** Base64url without padding. */
  static String encode(byte[] data) {
    return ENCODER.encodeToString(data);
  }

  /**
   * Reads canonical base64url without padding: anything outside the alphabet (padding and line
   * breaks included) and unused bits set in the last character are refused.
   *
   * @return the bytes, or null
   */
  static byte @Nullable [] decode(String s) {
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      boolean ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_';
      if (!ok) {
        return null;
      }
    }
    byte[] out;
    try {
      out = DECODER.decode(s);
    } catch (IllegalArgumentException e) {
      return null;
    }
    // the decoder ignores unused bits of the last character: a canonical text encodes back to itself
    return ENCODER.encodeToString(out).equals(s) ? out : null;
  }

  /** Whether a key id is {@code [a-z0-9]{1,16}} and not {@code erased}. */
  static boolean validKid(String s) {
    if (s.isEmpty() || s.length() > MAX_KID_LENGTH || s.equals(MARKER_KID)) {
      return false;
    }
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if ((c < 'a' || c > 'z') && (c < '0' || c > '9')) {
        return false;
      }
    }
    return true;
  }

  /**
   * Reads {@code <kid>:<base64url of 32 bytes>[,...]}, the current key first: 1 to {@link #MAX_KEYS}
   * entries, each kid valid and distinct. White space around the text and around an entry is
   * ignored, and so is {@code =} padding of the key.
   *
   * @throws IllegalArgumentException for anything else; the message names a kid at most, never key
   *     material
   */
  static List<RingKey> parse(String text) {
    List<RingKey> out = new ArrayList<>();
    for (String entry : trim(text).split(",", -1)) {
      String e = trim(entry);
      int colon = e.indexOf(':');
      String kid = colon < 0 ? "" : e.substring(0, colon);
      if (colon < 0 || !validKid(kid)) {
        throw new IllegalArgumentException(
            "each entry is <kid>:<base64url of 32 random bytes>, the kid [a-z0-9]{1,16} and not 'erased'");
      }
      byte[] key = decode(stripPadding(e.substring(colon + 1)));
      if (key == null || key.length != KEY_LENGTH) {
        throw new IllegalArgumentException("the key '" + kid + "' is not the base64url of 32 bytes");
      }
      for (RingKey k : out) {
        if (k.kid().equals(kid)) {
          throw new IllegalArgumentException("the kid '" + kid + "' is given twice");
        }
      }
      if (out.size() == MAX_KEYS) {
        throw new IllegalArgumentException("a key ring holds at most " + MAX_KEYS + " keys");
      }
      out.add(new RingKey(kid, key));
    }
    return List.copyOf(out);
  }

  private static String stripPadding(String s) {
    int end = s.length();
    while (end > 0 && s.charAt(end - 1) == '=') {
      end--;
    }
    return s.substring(0, end);
  }

  /** Writes a ring as {@link #parse} reads it, without padding. */
  static String format(List<RingKey> keys) {
    StringBuilder sb = new StringBuilder();
    for (RingKey k : keys) {
      if (!sb.isEmpty()) {
        sb.append(',');
      }
      sb.append(k.kid()).append(':').append(encode(k.key()));
    }
    return sb.toString();
  }

  /** The marker, when the text is one: it starts with {@code erased:} after trimming. */
  static Optional<Marker> parseMarker(String text) {
    String t = trim(text);
    if (!t.startsWith(MARKER_PREFIX)) {
      return Optional.empty();
    }
    String rest = t.substring(MARKER_PREFIX.length());
    if (!MARKER_INSTANT.matcher(rest).matches()) {
      return Optional.of(new Marker(null));
    }
    try {
      return Optional.of(
          new Marker(LocalDateTime.parse(rest.substring(0, rest.length() - 1)).toInstant(ZoneOffset.UTC)));
    } catch (DateTimeParseException e) {
      return Optional.of(new Marker(null));
    }
  }

  /** The marker of a key destroyed at an instant: UTC, to the second. */
  static String formatMarker(Instant at) {
    return MARKER_PREFIX + MARKER_FORMAT.format(at);
  }

  /** Looks a key up by its id. */
  static Optional<RingKey> byKid(List<RingKey> keys, String kid) {
    for (RingKey k : keys) {
      if (k.kid().equals(kid)) {
        return Optional.of(k);
      }
    }
    return Optional.empty();
  }
}
