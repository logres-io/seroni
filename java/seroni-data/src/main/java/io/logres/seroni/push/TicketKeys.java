package io.logres.seroni.push;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.interfaces.EdECPublicKey;
import java.security.spec.EdECPoint;
import java.security.spec.NamedParameterSpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * The ticket keys ({@code push.ticket.key}, push contract 6.4): Ed25519, the signing key first and
 * the previous one second (its public half stays in the JWKS so tickets it signed still verify at
 * the gateway). Tickets are JWS compact, {@code alg} {@code EdDSA}; the Logres push gateway verifies
 * them with the keys the sync sends it.
 */
final class TicketKeys {

  /** Every ticket's {@code aud}. */
  static final String AUDIENCE = "fw-push";

  /** How long a minted ticket may be used to subscribe ({@code exp - iat}). */
  static final long TTL_SECONDS = 120;

  /** The most patterns one ticket carries. */
  static final int MAX_TOPICS = 100;

  private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();
  private static final Base64.Decoder B64D = Base64.getUrlDecoder();

  private record Key(String kid, PrivateKey privateKey, byte[] publicBytes) {}

  private final List<Key> keys;

  private TicketKeys(List<Key> keys) {
    this.keys = keys;
  }

  /**
   * Reads {@code <kid>:<base64url of a 32-byte Ed25519 seed>}, comma-separated, the signing key
   * first, at most two, kids {@code [A-Za-z0-9._-]{1,64}} and distinct.
   *
   * @throws IllegalArgumentException when the text is not that
   */
  static TicketKeys parse(String text) {
    List<Key> out = new ArrayList<>();
    for (String raw : text.split(",", -1)) {
      String entry = raw.strip();
      int colon = entry.indexOf(':');
      if (colon < 0 || !validKid(entry.substring(0, colon))) {
        throw new IllegalArgumentException(
            "each key is <kid>:<base64url of a 32-byte Ed25519 seed>, the kid [A-Za-z0-9._-]{1,64}");
      }
      String kid = entry.substring(0, colon);
      byte[] seed;
      try {
        seed = B64D.decode(entry.substring(colon + 1));
      } catch (IllegalArgumentException e) {
        seed = new byte[0];
      }
      if (seed.length != 32) {
        throw new IllegalArgumentException("key '" + kid + "' is not the base64url of a 32-byte Ed25519 seed");
      }
      for (Key k : out) {
        if (k.kid().equals(kid)) {
          throw new IllegalArgumentException("the kid '" + kid + "' is given twice");
        }
      }
      KeyPair pair = fromSeed(seed);
      out.add(new Key(kid, pair.getPrivate(), rawPublic((EdECPublicKey) pair.getPublic())));
    }
    if (out.size() > 2) {
      throw new IllegalArgumentException("at most two keys: the current one and the previous one");
    }
    return new TicketKeys(List.copyOf(out));
  }

  /** The Ed25519 key pair of a seed: the JDK derives the key from the 32 bytes its generator reads. */
  private static KeyPair fromSeed(byte[] seed) {
    try {
      KeyPairGenerator generator = KeyPairGenerator.getInstance("Ed25519");
      generator.initialize(NamedParameterSpec.ED25519, new FixedRandom(seed));
      return generator.generateKeyPair();
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("Ed25519 is not available", e);
    }
  }

  /** A random source that returns the bytes it was given: the seed. */
  private static final class FixedRandom extends SecureRandom {
    private static final long serialVersionUID = 1L;
    private final byte[] seed;

    FixedRandom(byte[] seed) {
      this.seed = seed.clone();
    }

    @Override
    public void nextBytes(byte[] bytes) {
      System.arraycopy(seed, 0, bytes, 0, Math.min(bytes.length, seed.length));
    }
  }

  /** The 32 bytes of RFC 8032: y little-endian, the high bit of the last byte the parity of x. */
  private static byte[] rawPublic(EdECPublicKey key) {
    EdECPoint point = key.getPoint();
    byte[] y = point.getY().toByteArray(); // big-endian, may carry a sign byte
    byte[] out = new byte[32];
    for (int i = 0; i < 32 && i < y.length; i++) {
      out[i] = y[y.length - 1 - i];
    }
    if (point.isXOdd()) {
      out[31] |= (byte) 0x80;
    }
    return out;
  }

  private static boolean validKid(String s) {
    if (s.isEmpty() || s.length() > 64) {
      return false;
    }
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      boolean ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
      if (!ok) {
        return false;
      }
    }
    return true;
  }

  /** The JWKS of the public keys, current first (the keys the sync sends the gateway). */
  byte[] jwks() {
    StringBuilder out = new StringBuilder("{\"keys\":[");
    for (int i = 0; i < keys.size(); i++) {
      Key k = keys.get(i);
      if (i > 0) {
        out.append(',');
      }
      out.append("{\"kty\":\"OKP\",\"crv\":\"Ed25519\",\"kid\":")
          .append(jsonString(k.kid()))
          .append(",\"x\":\"")
          .append(B64.encodeToString(k.publicBytes()))
          .append("\",\"alg\":\"EdDSA\",\"use\":\"sig\"}");
    }
    return out.append("]}").toString().getBytes(StandardCharsets.UTF_8);
  }

  /** The ticket's claims, in the order they are written. */
  record Claims(
      String iss,
      String client,
      List<String> topics,
      @Nullable String sub,
      @Nullable String jkt,
      long iat,
      long exp,
      long streamExp) {}

  /** Signs the claims as a JWS compact with the signing key's kid. */
  String sign(Claims c) {
    Key key = keys.getFirst();
    StringBuilder claims = new StringBuilder("{\"iss\":").append(jsonString(c.iss()));
    claims.append(",\"aud\":\"").append(AUDIENCE).append('"');
    claims.append(",\"client\":").append(jsonString(c.client()));
    claims.append(",\"topics\":[");
    for (int i = 0; i < c.topics().size(); i++) {
      if (i > 0) {
        claims.append(',');
      }
      claims.append(jsonString(c.topics().get(i)));
    }
    claims.append(']');
    if (c.sub() != null && !c.sub().isEmpty()) {
      claims.append(",\"sub\":").append(jsonString(c.sub()));
    }
    if (c.jkt() != null && !c.jkt().isEmpty()) {
      claims.append(",\"cnf\":{\"jkt\":").append(jsonString(c.jkt())).append('}');
    }
    claims.append(",\"iat\":").append(c.iat()).append(",\"exp\":").append(c.exp());
    if (c.streamExp() != 0) {
      claims.append(",\"stream-exp\":").append(c.streamExp());
    }
    claims.append('}');
    String header = "{\"alg\":\"EdDSA\",\"kid\":" + jsonString(key.kid()) + "}";
    String signed = b64(header.getBytes(StandardCharsets.UTF_8)) + "." + b64(claims.toString().getBytes(StandardCharsets.UTF_8));
    return signed + "." + signature(signed);
  }

  /** The signature part (canonical base64url) over the text {@code header.claims}, with the signing key. */
  private String signature(String signed) {
    try {
      Signature signature = Signature.getInstance("Ed25519");
      signature.initSign(keys.getFirst().privateKey());
      signature.update(signed.getBytes(StandardCharsets.US_ASCII));
      return b64(signature.sign());
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("cannot sign a ticket", e);
    }
  }

  private static String b64(byte[] bytes) {
    return B64.encodeToString(bytes);
  }

  /** A JSON string: quotes, backslash and control characters escaped, everything else as is. */
  private static String jsonString(String s) {
    StringBuilder out = new StringBuilder(s.length() + 2).append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> out.append("\\\"");
        case '\\' -> out.append("\\\\");
        case '\n' -> out.append("\\n");
        case '\r' -> out.append("\\r");
        case '\t' -> out.append("\\t");
        case '\b' -> out.append("\\b");
        case '\f' -> out.append("\\f");
        default -> {
          if (c < 0x20) {
            out.append(String.format("\\u%04x", (int) c));
          } else {
            out.append(c);
          }
        }
      }
    }
    return out.append('"').toString();
  }
}
