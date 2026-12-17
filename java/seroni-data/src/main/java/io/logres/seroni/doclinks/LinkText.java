package io.logres.seroni.doclinks;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.Locale;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * The text of a link (contract sections 3 and 5.1, step 3): the secret's encoding and hash, the
 * URL, the parser of the query string and the check of the id. Fixed by {@code
 * conformance/document-links/links.json}.
 */
final class LinkText {

  /** The size of a link's secret: 256 random bits. */
  static final int SECRET_BYTES = 32;

  /** The text of a secret: 43 characters of base64url without padding. */
  static final int SECRET_LENGTH = 43;

  private static final String TSID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  private static final Pattern SECRET_TEXT = Pattern.compile("[A-Za-z0-9_-]{43}");
  private static final Pattern LANGUAGE = Pattern.compile("[a-z0-9-]{1,35}");
  private static final Base64.Encoder ENCODER = Base64.getUrlEncoder().withoutPadding();

  private LinkText() {}

  /** The secret's text: base64url without padding. */
  static String encode(byte[] secret) {
    return ENCODER.encodeToString(secret);
  }

  /** {@code {base}/{id}?k={secret}}; {@code base} already holds the path. */
  static String url(String base, String id, byte[] secret) {
    return base + "/" + id + "?k=" + encode(secret);
  }

  /** The start of every link: the public base URL without a trailing {@code /}, then the path. */
  static String base(String publicBaseUrl, String path) {
    String b = publicBaseUrl.endsWith("/") ? publicBaseUrl.substring(0, publicBaseUrl.length() - 1) : publicBaseUrl;
    return b + path;
  }

  /** The SHA-256 of the secret's bytes: what the table stores. */
  static byte[] sha256(byte[] bytes) {
    try {
      return MessageDigest.getInstance("SHA-256").digest(bytes);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is not available", e);
    }
  }

  /**
   * The secret of a query string as sent (still percent-encoded): exactly one parameter named
   * exactly {@code k}, of 43 canonical base64url characters. Other parameters are ignored.
   *
   * @return the 32 bytes, or null when the query is refused
   */
  static byte @Nullable [] parseSecret(@Nullable String rawQuery) {
    if (rawQuery == null) {
      return null;
    }
    String found = null;
    int count = 0;
    for (String part : rawQuery.split("&", -1)) {
      int eq = part.indexOf('=');
      String name = eq < 0 ? part : part.substring(0, eq);
      if (!name.equals("k")) {
        continue;
      }
      count++;
      found = eq < 0 ? "" : part.substring(eq + 1);
    }
    if (count != 1 || found == null || !SECRET_TEXT.matcher(found).matches()) {
      return null;
    }
    byte[] bytes;
    try {
      bytes = Base64.getUrlDecoder().decode(found);
    } catch (IllegalArgumentException e) {
      return null;
    }
    // canonical: the two spare bits of the last character are zero, so the text encodes back
    if (bytes.length != SECRET_BYTES || !encode(bytes).equals(found)) {
      return null;
    }
    return bytes;
  }

  /** Whether {@code id} is {@code dl_} and a TSID in its canonical text. */
  static boolean validId(String id) {
    String prefix = DocumentLinks.ID_PREFIX + "_";
    if (!id.startsWith(prefix) || id.length() != prefix.length() + 13) {
      return false;
    }
    for (int i = prefix.length(); i < id.length(); i++) {
      int digit = TSID_ALPHABET.indexOf(id.charAt(i));
      // 13 characters hold 65 bits: the first must not use the 65th, or the value wraps
      if (digit < 0 || (i == prefix.length() && digit >= 16)) {
        return false;
      }
    }
    return true;
  }

  /**
   * The reference's rule (mail contract section 3): 1 to 255 code points, no control character, no
   * lone surrogate (which is not text).
   */
  static boolean validReference(String s) {
    if (s.isEmpty() || s.codePointCount(0, s.length()) > 255) {
      return false;
    }
    return s.codePoints().noneMatch(cp -> Character.isISOControl(cp) || (cp >= Character.MIN_SURROGATE && cp <= Character.MAX_SURROGATE));
  }

  /**
   * The first tag of an {@code Accept-Language} header, lower case: {@code ""} when there is none
   * or it is not a language tag.
   */
  static String language(@Nullable String header) {
    if (header == null) {
      return "";
    }
    String tag = header;
    int comma = tag.indexOf(',');
    if (comma >= 0) {
      tag = tag.substring(0, comma);
    }
    int semi = tag.indexOf(';');
    if (semi >= 0) {
      tag = tag.substring(0, semi);
    }
    tag = tag.strip().toLowerCase(Locale.ROOT);
    if (tag.isEmpty() || tag.equals("*") || !LANGUAGE.matcher(tag).matches()) {
      return "";
    }
    return tag;
  }

  /** The bytes of a text in UTF-8. */
  static byte[] utf8(String text) {
    return text.getBytes(StandardCharsets.UTF_8);
  }
}
