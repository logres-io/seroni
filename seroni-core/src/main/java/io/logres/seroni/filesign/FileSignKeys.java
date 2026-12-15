package io.logres.seroni.filesign;

import java.math.BigInteger;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.Signature;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.RSAPublicKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Key types, generation, and JWK/JWKS handling for {@code fc-file-sig/v1} ({@code EdDSA}, {@code
 * RS256}, and FIPS 204 {@code ML-DSA-65}).
 */
public final class FileSignKeys {

  public static final String ALG_EDDSA = "EdDSA";
  public static final String ALG_RS256 = "RS256";
  public static final String ALG_ML_DSA_65 = "ML-DSA-65";

  static final int MIN_RSA_BITS = 2048;
  static final int ED25519_PUB_BYTES = 32;
  static final int ED25519_SIG_BYTES = 64;
  static final int ML_DSA_65_PUB_BYTES = 1952;
  static final int ML_DSA_65_SIG_BYTES = 3309;

  private static final byte[] ED25519_SPKI_PREFIX =
      HexFormat.of().parseHex("302a300506032b6570032100");
  private static final byte[] ML_DSA_65_SPKI_PREFIX =
      HexFormat.of().parseHex("308207b2300b0609608648016503040312038207a100");

  static final JsonMapper JSON = JsonMapper.builder().build();

  private FileSignKeys() {}

  /** A private signing key paired with its key id and algorithm. */
  public record SigningKey(String kid, String alg, PrivateKey privateKey, PublicKey publicKey) {
    public SigningKey {
      validateKid(kid);
      if (!isAllowedAlg(alg)) {
        throw new IllegalArgumentException("unsupported alg: " + alg);
      }
    }

    public PublicKeyEntry toPublic() {
      return new PublicKeyEntry(kid, alg, publicKey);
    }

    byte[] signMessage(byte[] msg) {
      try {
        Signature sig = Signature.getInstance(jcaAlg(alg));
        sig.initSign(privateKey);
        sig.update(msg);
        return sig.sign();
      } catch (GeneralSecurityException e) {
        throw new IllegalStateException("sign failed for " + alg + "/" + kid, e);
      }
    }
  }

  /** A trusted public key paired with its key id and algorithm. */
  public record PublicKeyEntry(String kid, String alg, PublicKey key) {
    public PublicKeyEntry {
      validateKid(kid);
      if (!isAllowedAlg(alg)) {
        throw new IllegalArgumentException("unsupported alg: " + alg);
      }
    }

    boolean verifyMessage(byte[] msg, byte[] sigBytes) {
      if (ALG_EDDSA.equals(alg) && sigBytes.length != ED25519_SIG_BYTES) {
        return false;
      }
      if (ALG_ML_DSA_65.equals(alg) && sigBytes.length != ML_DSA_65_SIG_BYTES) {
        return false;
      }
      try {
        Signature sig = Signature.getInstance(jcaAlg(alg));
        sig.initVerify(key);
        sig.update(msg);
        return sig.verify(sigBytes);
      } catch (GeneralSecurityException e) {
        return false;
      }
    }

    public Map<String, Object> toJwk() {
      Map<String, Object> m = new LinkedHashMap<>();
      switch (alg) {
        case ALG_EDDSA -> {
          byte[] spki = key.getEncoded();
          byte[] raw = Arrays.copyOfRange(spki, spki.length - ED25519_PUB_BYTES, spki.length);
          m.put("kty", "OKP");
          m.put("crv", "Ed25519");
          m.put("use", "sig");
          m.put("alg", ALG_EDDSA);
          m.put("kid", kid);
          m.put("x", encodeB64(raw));
        }
        case ALG_RS256 -> {
          RSAPublicKey rsa = (RSAPublicKey) key;
          m.put("kty", "RSA");
          m.put("use", "sig");
          m.put("alg", ALG_RS256);
          m.put("kid", kid);
          m.put("n", encodeB64(unsignedBytes(rsa.getModulus())));
          m.put("e", encodeB64(unsignedBytes(rsa.getPublicExponent())));
        }
        case ALG_ML_DSA_65 -> {
          byte[] spki = key.getEncoded();
          byte[] raw = Arrays.copyOfRange(spki, spki.length - ML_DSA_65_PUB_BYTES, spki.length);
          m.put("kty", "AKP");
          m.put("use", "sig");
          m.put("alg", ALG_ML_DSA_65);
          m.put("kid", kid);
          m.put("pub", encodeB64(raw));
        }
        default -> throw new IllegalStateException("unsupported alg: " + alg);
      }
      return m;
    }
  }

  /** Lookup interface for resolving a public key by kid. */
  @FunctionalInterface
  public interface KeySource {
    Optional<PublicKeyEntry> key(String kid);
  }

  /** Immutable in-memory set of public keys indexed by kid. */
  public static final class KeySet implements KeySource {
    private final Map<String, PublicKeyEntry> byKid;

    private KeySet(Map<String, PublicKeyEntry> byKid) {
      this.byKid = Map.copyOf(byKid);
    }

    public static KeySet of(PublicKeyEntry... entries) {
      return of(List.of(entries));
    }

    public static KeySet of(List<PublicKeyEntry> entries) {
      Map<String, PublicKeyEntry> m = new LinkedHashMap<>();
      for (PublicKeyEntry e : entries) {
        if (m.putIfAbsent(e.kid(), e) != null) {
          throw new IllegalArgumentException("duplicate kid: " + e.kid());
        }
      }
      return new KeySet(m);
    }

    public static KeySet fromSigners(SigningKey... signers) {
      List<PublicKeyEntry> pubs = new ArrayList<>(signers.length);
      for (SigningKey s : signers) {
        pubs.add(s.toPublic());
      }
      return of(pubs);
    }

    @Override
    public Optional<PublicKeyEntry> key(String kid) {
      return Optional.ofNullable(byKid.get(kid));
    }

    public byte[] toJwksJson() {
      List<Map<String, Object>> list = new ArrayList<>(byKid.size());
      for (PublicKeyEntry e : byKid.values()) {
        list.add(e.toJwk());
      }
      return JSON.writeValueAsBytes(Map.of("keys", list));
    }

    public static KeySet parseJwks(byte[] jwksJson) {
      JsonNode root = JSON.readTree(jwksJson);
      JsonNode keys = root.path("keys");
      if (!keys.isArray()) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "JWKS missing keys array");
      }
      List<PublicKeyEntry> entries = new ArrayList<>();
      for (JsonNode jwk : keys) {
        PublicKeyEntry entry = parseJwk(jwk);
        if (entry != null) {
          entries.add(entry);
        }
      }
      return of(entries);
    }
  }

  public static SigningKey generateEd25519(String kid) {
    try {
      KeyPairGenerator kpg = KeyPairGenerator.getInstance("Ed25519");
      KeyPair kp = kpg.generateKeyPair();
      return new SigningKey(kid, ALG_EDDSA, kp.getPrivate(), kp.getPublic());
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("Ed25519 keygen failed", e);
    }
  }

  public static SigningKey generateRsa(String kid, int bits) {
    if (bits < MIN_RSA_BITS) {
      bits = MIN_RSA_BITS;
    }
    try {
      KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
      kpg.initialize(bits);
      KeyPair kp = kpg.generateKeyPair();
      return new SigningKey(kid, ALG_RS256, kp.getPrivate(), kp.getPublic());
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("RSA keygen failed", e);
    }
  }

  public static SigningKey generateMlDsa65(String kid) {
    try {
      KeyPairGenerator kpg = KeyPairGenerator.getInstance("ML-DSA-65");
      KeyPair kp = kpg.generateKeyPair();
      return new SigningKey(kid, ALG_ML_DSA_65, kp.getPrivate(), kp.getPublic());
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("ML-DSA-65 keygen failed", e);
    }
  }

  static @Nullable PublicKeyEntry parseJwk(JsonNode jwk) {
    String kid = jwk.path("kid").asString("");
    if (kid.isEmpty() || !isValidKid(kid)) {
      return null;
    }
    String use = jwk.path("use").asString("sig");
    if (!use.isEmpty() && !use.equals("sig")) {
      return null;
    }
    String kty = jwk.path("kty").asString("");
    try {
      return switch (kty) {
        case "OKP" -> {
          String crv = jwk.path("crv").asString("");
          String alg = jwk.path("alg").asString(ALG_EDDSA);
          if (!crv.equals("Ed25519") || !alg.equals(ALG_EDDSA)) {
            yield null;
          }
          if (jwk.has("d")) {
            throw new FileSignException(
                FileSignException.REASON_MALFORMED, "JWK carries private member d");
          }
          byte[] raw = decodeB64(jwk.path("x").asString(""));
          if (raw.length != ED25519_PUB_BYTES) {
            throw new FileSignException(
                FileSignException.REASON_MALFORMED, "invalid Ed25519 key length for " + kid);
          }
          byte[] spki = concat(ED25519_SPKI_PREFIX, raw);
          PublicKey pub = KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(spki));
          yield new PublicKeyEntry(kid, ALG_EDDSA, pub);
        }
        case "RSA" -> {
          String alg = jwk.path("alg").asString(ALG_RS256);
          if (!alg.equals(ALG_RS256)) {
            yield null;
          }
          if (jwk.has("d")) {
            throw new FileSignException(
                FileSignException.REASON_MALFORMED, "JWK carries private member d");
          }
          byte[] nb = decodeB64(jwk.path("n").asString(""));
          byte[] eb = decodeB64(jwk.path("e").asString(""));
          if (nb.length == 0 || eb.length == 0) {
            throw new FileSignException(
                FileSignException.REASON_MALFORMED, "missing RSA n/e for " + kid);
          }
          BigInteger n = new BigInteger(1, nb);
          BigInteger e = new BigInteger(1, eb);
          if (n.bitLength() < MIN_RSA_BITS
              || e.compareTo(BigInteger.valueOf(3)) < 0
              || !e.testBit(0)) {
            throw new FileSignException(
                FileSignException.REASON_MALFORMED, "weak RSA key for " + kid);
          }
          PublicKey pub = KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(n, e));
          yield new PublicKeyEntry(kid, ALG_RS256, pub);
        }
        case "AKP" -> {
          String alg = jwk.path("alg").asString("");
          if (!alg.equals(ALG_ML_DSA_65)) {
            yield null;
          }
          if (jwk.has("priv")) {
            throw new FileSignException(
                FileSignException.REASON_MALFORMED, "AKP JWK carries private member priv");
          }
          byte[] raw = decodeB64(jwk.path("pub").asString(""));
          if (raw.length != ML_DSA_65_PUB_BYTES) {
            throw new FileSignException(
                FileSignException.REASON_MALFORMED, "invalid ML-DSA-65 key length for " + kid);
          }
          byte[] spki = concat(ML_DSA_65_SPKI_PREFIX, raw);
          PublicKey pub =
              KeyFactory.getInstance("ML-DSA-65").generatePublic(new X509EncodedKeySpec(spki));
          yield new PublicKeyEntry(kid, ALG_ML_DSA_65, pub);
        }
        default -> null;
      };
    } catch (GeneralSecurityException e) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "cannot parse JWK " + kid, e);
    }
  }

  static String jcaAlg(String alg) {
    return switch (alg) {
      case ALG_EDDSA -> "Ed25519";
      case ALG_RS256 -> "SHA256withRSA";
      case ALG_ML_DSA_65 -> "ML-DSA";
      default -> throw new IllegalArgumentException("unsupported alg: " + alg);
    };
  }

  static boolean isClassicalAlg(String alg) {
    return ALG_EDDSA.equals(alg) || ALG_RS256.equals(alg);
  }

  static boolean isAllowedAlg(String alg) {
    return ALG_EDDSA.equals(alg) || ALG_RS256.equals(alg) || ALG_ML_DSA_65.equals(alg);
  }

  static void validateKid(String kid) {
    if (!isValidKid(kid)) {
      throw new IllegalArgumentException("invalid kid: " + kid);
    }
  }

  static boolean isValidKid(String kid) {
    if (kid.isEmpty() || kid.length() > 64) {
      return false;
    }
    for (int i = 0; i < kid.length(); i++) {
      char c = kid.charAt(i);
      boolean ok =
          (c >= 'a' && c <= 'z')
              || (c >= 'A' && c <= 'Z')
              || (c >= '0' && c <= '9')
              || c == '.'
              || c == '_'
              || c == '-';
      if (!ok) {
        return false;
      }
    }
    return true;
  }

  static String encodeB64(byte[] bytes) {
    return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
  }

  static byte[] decodeB64(String s) {
    if (s.isEmpty()) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty base64url");
    }
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      boolean ok =
          (c >= 'a' && c <= 'z')
              || (c >= 'A' && c <= 'Z')
              || (c >= '0' && c <= '9')
              || c == '-'
              || c == '_';
      if (!ok) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "non-canonical base64url character");
      }
    }
    try {
      byte[] decoded = Base64.getUrlDecoder().decode(s);
      if (!encodeB64(decoded).equals(s)) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "non-canonical base64url trailing bits");
      }
      return decoded;
    } catch (IllegalArgumentException e) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "invalid base64url", e);
    }
  }

  private static byte[] concat(byte[] a, byte[] b) {
    byte[] out = new byte[a.length + b.length];
    System.arraycopy(a, 0, out, 0, a.length);
    System.arraycopy(b, 0, out, a.length, b.length);
    return out;
  }

  private static byte[] unsignedBytes(BigInteger v) {
    byte[] b = v.toByteArray();
    if (b.length > 1 && b[0] == 0) {
      return Arrays.copyOfRange(b, 1, b.length);
    }
    return b;
  }
}
