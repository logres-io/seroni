package io.logres.seroni.protect;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Optional;
import javax.crypto.AEADBadTagException;
import javax.crypto.Cipher;
import javax.crypto.KDF;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.HKDFParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * The stored form, version 1 (data-protection contract section 4), on the JDK's own cryptography:
 * HKDF-SHA-256 ({@link KDF}), AES-256-GCM ({@link Cipher}) and HMAC-SHA-256 ({@link Mac}). Every
 * name here is part of the bytes a Go replica must reproduce; {@code conformance/protect} pins them.
 */
final class Crypt {

  /** Opens the associated data and every HKDF info. */
  static final String FORMAT_NAME = "fw-protect/v1";
  /** Opens a sealed text: {@code fwp1.<kid>.<data>}. */
  static final String SEALED_PREFIX = "fwp1";
  /** AES-GCM's nonce, in bytes. */
  static final int NONCE_SIZE = 12;
  /** AES-GCM's tag, in bytes: a sealed text is 28 bytes longer than its plaintext before encoding. */
  static final int TAG_SIZE = 16;

  /**
   * A sealed text split into its key id and its bytes.
   *
   * @param kid the key id
   * @param data the nonce, the ciphertext and the tag
   */
  record Parsed(String kid, byte[] data) {}

  private Crypt() {}

  /**
   * The key of one purpose ({@code seal} or {@code index}) for one field: HKDF-SHA-256 of the ring
   * key, no salt, the info {@code fw-protect/v1/<purpose>/<label>}, 32 bytes.
   */
  static byte[] derive(byte[] key, String purpose, String label) throws GeneralSecurityException {
    KDF hkdf = KDF.getInstance("HKDF-SHA256");
    byte[] info = (FORMAT_NAME + "/" + purpose + "/" + label).getBytes(StandardCharsets.UTF_8);
    return hkdf.deriveData(HKDFParameterSpec.ofExtract().addIKM(key).thenExpand(info, KeyRing.KEY_LENGTH));
  }

  /**
   * The data bound into every sealed text: the format name, the client id and the field's label,
   * each followed by a zero byte. None of the three can contain one.
   */
  static byte[] associated(String client, String label) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    for (String part : new String[] {FORMAT_NAME, client, label}) {
      out.writeBytes(part.getBytes(StandardCharsets.UTF_8));
      out.write(0);
    }
    return out.toByteArray();
  }

  private static Cipher gcm(int mode, RingKey k, String label, byte[] nonce) throws GeneralSecurityException {
    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(mode, new SecretKeySpec(derive(k.key(), "seal", label), "AES"), new GCMParameterSpec(TAG_SIZE * 8, nonce));
    return cipher;
  }

  /**
   * Seals a plaintext for a client and a field under a ring key with the nonce given, and writes it
   * {@code fwp1.<kid>.<base64url, no padding, of nonce, ciphertext and tag>}.
   */
  static String seal(RingKey k, String client, String label, byte[] nonce, byte[] plaintext) throws GeneralSecurityException {
    Cipher cipher = gcm(Cipher.ENCRYPT_MODE, k, label, nonce);
    cipher.updateAAD(associated(client, label));
    byte[] sealed = cipher.doFinal(plaintext);
    byte[] data = new byte[NONCE_SIZE + sealed.length];
    System.arraycopy(nonce, 0, data, 0, NONCE_SIZE);
    System.arraycopy(sealed, 0, data, NONCE_SIZE, sealed.length);
    return SEALED_PREFIX + "." + k.kid() + "." + KeyRing.encode(data);
  }

  /**
   * Splits a sealed text, or empty for anything that is not {@code fwp1.<kid>.<canonical base64url
   * of at least 28 bytes>}.
   */
  static Optional<Parsed> parse(String text) {
    String[] parts = text.split("\\.", -1);
    if (parts.length != 3 || !parts[0].equals(SEALED_PREFIX) || !KeyRing.validKid(parts[1])) {
      return Optional.empty();
    }
    byte[] data = KeyRing.decode(parts[2]);
    if (data == null || data.length < NONCE_SIZE + TAG_SIZE) {
      return Optional.empty();
    }
    return Optional.of(new Parsed(parts[1], data));
  }

  /**
   * Opens the bytes of a sealed text for a client and a field under a ring key: empty when the text
   * was sealed for another client, another field or under another key, or was altered; nothing of
   * the plaintext is returned then.
   */
  static Optional<byte[]> open(RingKey k, String client, String label, byte[] data) throws GeneralSecurityException {
    byte[] nonce = new byte[NONCE_SIZE];
    System.arraycopy(data, 0, nonce, 0, NONCE_SIZE);
    Cipher cipher = gcm(Cipher.DECRYPT_MODE, k, label, nonce);
    cipher.updateAAD(associated(client, label));
    try {
      return Optional.of(cipher.doFinal(data, NONCE_SIZE, data.length - NONCE_SIZE));
    } catch (AEADBadTagException e) {
      return Optional.empty();
    }
  }

  /**
   * The equality-index value of a normalised plaintext for a field under a ring key: {@code
   * <kid>.<base64url, no padding, of HMAC-SHA-256 under the field's index key>}.
   */
  static String index(RingKey k, String label, String normalised) throws GeneralSecurityException {
    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(derive(k.key(), "index", label), "HmacSHA256"));
    return k.kid() + "." + KeyRing.encode(mac.doFinal(normalised.getBytes(StandardCharsets.UTF_8)));
  }
}
