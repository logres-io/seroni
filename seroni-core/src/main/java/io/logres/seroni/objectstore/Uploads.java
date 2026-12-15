package io.logres.seroni.objectstore;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.HexFormat;

/** What the memory and folder drivers share about multipart uploads (contract section 16.1). */
final class Uploads {

  private static final SecureRandom RANDOM = new SecureRandom();

  private Uploads() {}

  /** An upload's id: 128 random bits in hexadecimal. */
  static String newId() {
    byte[] rnd = new byte[16];
    RANDOM.nextBytes(rnd);
    return HexFormat.of().formatHex(rnd);
  }

  /** Whether the id has the shape {@link #newId} makes, which keeps an id from naming a path. */
  static boolean isId(String id) {
    if (id.length() != 32) {
      return false;
    }
    for (int i = 0; i < id.length(); i++) {
      char c = id.charAt(i);
      if ((c < '0' || c > '9') && (c < 'a' || c > 'f')) {
        return false;
      }
    }
    return true;
  }

  static MessageDigest digest() {
    try {
      return MessageDigest.getInstance("SHA-256");
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is not available", e);
    }
  }

  /** A part's tag: the first 32 hexadecimal digits of the SHA-256 of its bytes, in double quotes. */
  static String tag(MessageDigest digest) {
    return "\"" + HexFormat.of().formatHex(digest.digest()).substring(0, 32) + "\"";
  }

  static <T> UploadResult<T> notFound(String store, Upload up) {
    return new UploadResult.NotFound<>(store, up.key());
  }
}
