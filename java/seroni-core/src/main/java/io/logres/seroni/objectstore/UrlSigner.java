package io.logres.seroni.objectstore;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.InvalidKeyException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.jspecify.annotations.Nullable;

/**
 * Signs and verifies the application-route URLs of every memory and folder store of one
 * application (object-stores contract section 13). A URL is
 *
 * <pre>
 * {public-base-url}{path}/{store}?v=1&amp;key=..&amp;exp=..[&amp;ct=..&amp;len=..][&amp;dl=..][&amp;upload=..&amp;part=..]&amp;kid=..&amp;sig=..
 * </pre>
 *
 * and {@code sig} is the base64url (no padding) of HMAC-SHA256, with the key named by {@code kid},
 * over ten fields each followed by a line feed: the format name, the method, the store, the key,
 * {@code exp}, the content type, the length, the download name, the upload id and the part number
 * (empty where one does not apply).
 */
final class UrlSigner {

  /** The first signed field, naming the format's version. */
  static final String FORMAT = "fw-object-url-v1";

  /** The key id of the key a process makes for itself when none is configured. */
  static final String PROCESS_KID = "process";

  private static final Pattern KID = Pattern.compile("[A-Za-z0-9._-]{1,64}");
  private static final List<String> PARAMS = List.of("v", "key", "exp", "ct", "len", "dl", "upload", "part", "kid", "sig");
  private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();

  /** One entry of {@code object-stores.signed-urls.key}. */
  static final class SigningKey {
    final String kid;
    private final byte[] secret;

    SigningKey(String kid, byte[] secret) {
      this.kid = kid;
      this.secret = secret.clone();
    }

    byte[] mac(String method, String store, Fields f) {
      try {
        Mac m = Mac.getInstance("HmacSHA256");
        m.init(new SecretKeySpec(secret, "HmacSHA256"));
        for (String field :
            List.of(FORMAT, method, store, f.key(), Long.toString(f.exp()), f.contentType(), f.length(), f.download(), f.uploadId(), f.part())) {
          m.update(field.getBytes(StandardCharsets.UTF_8));
          m.update((byte) '\n');
        }
        return m.doFinal();
      } catch (NoSuchAlgorithmException | InvalidKeyException e) {
        throw new IllegalStateException("HmacSHA256 is not available", e);
      }
    }

    /** Never the secret. */
    @Override
    public String toString() {
      return "SigningKey[" + kid + "]";
    }
  }

  /**
   * The fields of a URL beside the store and the method; {@code ""} where one does not apply.
   *
   * @param key the key
   * @param exp seconds since the epoch
   * @param contentType empty for a read and a part
   * @param length decimal; empty for a read
   * @param download the download name
   * @param uploadId empty unless a part
   * @param part decimal; empty unless a part
   */
  record Fields(String key, long exp, String contentType, String length, String download, String uploadId, String part) {}

  private final List<SigningKey> keys; // the signing key first; never empty
  private final String base; // public base URL followed by the path; "" when no public base URL is known
  private final InstantSource clock;

  UrlSigner(List<SigningKey> keys, String base, InstantSource clock) {
    if (keys.isEmpty()) {
      throw new IllegalArgumentException("a signer needs a key");
    }
    this.keys = List.copyOf(keys);
    this.base = base;
    this.clock = clock;
  }

  /**
   * Reads {@code <kid>:<base64url of 32 to 64 bytes>}, comma-separated, the signing key first, at
   * most two, kids distinct. The message of the exception never contains key material.
   */
  static List<SigningKey> parseKeys(String text) {
    List<SigningKey> out = new ArrayList<>();
    for (String entry : text.split(",", -1)) {
      String e = entry.strip();
      int colon = e.indexOf(':');
      String kid = colon < 0 ? "" : e.substring(0, colon);
      if (colon < 0 || !KID.matcher(kid).matches()) {
        throw new IllegalArgumentException(
            "each key is <kid>:<base64url of 32 to 64 random bytes>, the kid [A-Za-z0-9._-]{1,64}");
      }
      String material = e.substring(colon + 1);
      while (material.endsWith("=")) {
        material = material.substring(0, material.length() - 1);
      }
      byte[] raw;
      try {
        raw = Base64.getUrlDecoder().decode(material);
      } catch (IllegalArgumentException ex) {
        raw = new byte[0];
      }
      if (raw.length < 32 || raw.length > 64) {
        throw new IllegalArgumentException("key '" + kid + "' is not the base64url of 32 to 64 bytes");
      }
      for (SigningKey k : out) {
        if (k.kid.equals(kid)) {
          throw new IllegalArgumentException("the kid '" + kid + "' is given twice");
        }
      }
      out.add(new SigningKey(kid, raw));
    }
    if (out.size() > 2) {
      throw new IllegalArgumentException("at most two keys: the current one and the previous one");
    }
    return out;
  }

  /** The key of a process that was given none. */
  static SigningKey randomKey() {
    byte[] secret = new byte[32];
    new SecureRandom().nextBytes(secret);
    return new SigningKey(PROCESS_KID, secret);
  }

  // ---- signing -----------------------------------------------------------------------------

  SignedUrl read(String store, String key, ReadUrlOptions o) {
    String dl = o.downloadName() == null ? "" : o.downloadName();
    return sign(store, "GET", new Fields(key, 0, "", "", dl, "", ""), o.expiry());
  }

  SignedUrl write(String store, String key, WriteUrlOptions o) {
    String type = StoredObject.checkContentType(o.contentType());
    return sign(store, "PUT", new Fields(key, 0, type, Long.toString(o.size()), "", "", ""), o.expiry());
  }

  SignedUrl part(String store, Upload up, int part, PartUrlOptions o) {
    return sign(store, "PUT", new Fields(up.key(), 0, "", Long.toString(o.size()), "", up.id(), Integer.toString(part)), o.expiry());
  }

  private SignedUrl sign(String store, String method, Fields fields, Duration expiry) {
    if (base.isEmpty()) {
      throw new ObjectStoreUnsupportedException(
          "object store '"
              + store
              + "' cannot sign URLs: object-stores.signed-urls.public-base-url is not set, and the routes of"
              + " framework-objectstore-routes (ObjectRoutesModule) must be mounted");
    }
    Instant at = clock.instant().plus(expiry).truncatedTo(ChronoUnit.SECONDS);
    Fields f =
        new Fields(fields.key(), at.getEpochSecond(), fields.contentType(), fields.length(), fields.download(), fields.uploadId(), fields.part());
    SigningKey k = keys.get(0);
    StringBuilder b = new StringBuilder(base).append('/').append(store).append("?v=1");
    add(b, "key", f.key());
    add(b, "exp", Long.toString(f.exp()));
    add(b, "ct", f.contentType());
    add(b, "len", f.length());
    add(b, "dl", f.download());
    add(b, "upload", f.uploadId());
    add(b, "part", f.part());
    add(b, "kid", k.kid);
    add(b, "sig", B64.encodeToString(k.mac(method, store, f)));
    Map<String, String> headers = new LinkedHashMap<>();
    if (!f.contentType().isEmpty()) {
      headers.put("Content-Type", f.contentType());
    }
    return new SignedUrl(method, b.toString(), headers, at);
  }

  private static void add(StringBuilder b, String name, String value) {
    if (!value.isEmpty()) {
      b.append('&').append(name).append('=').append(queryEscape(value));
    }
  }

  /** As Go's {@code url.QueryEscape}: unreserved characters stay, a space is {@code +}, the rest {@code %XX}. */
  static String queryEscape(String value) {
    StringBuilder sb = new StringBuilder();
    for (byte b : value.getBytes(StandardCharsets.UTF_8)) {
      int c = b & 0xff;
      if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~') {
        sb.append((char) c);
      } else if (c == ' ') {
        sb.append('+');
      } else {
        sb.append('%').append(Character.toUpperCase(Character.forDigit(c >> 4, 16))).append(Character.toUpperCase(Character.forDigit(c & 0xf, 16)));
      }
    }
    return sb.toString();
  }

  // ---- verifying ---------------------------------------------------------------------------

  /**
   * Checks a request (contract section 13.3). {@code routed} answers the store of a name when its
   * signed URLs are application routes, else null.
   */
  SignedUrlCheck verify(String requestMethod, String store, @Nullable String rawQuery, Function<String, @Nullable ObjectStore> routed) {
    String method = requestMethod.equals("HEAD") ? "GET" : requestMethod;
    if (!method.equals("GET") && !method.equals("PUT")) {
      return invalid("the method is not GET or PUT");
    }
    Map<String, List<String>> query = parseQuery(rawQuery == null ? "" : rawQuery);
    if (query == null) {
      return invalid("the query string is malformed");
    }
    Map<String, String> p = new HashMap<>();
    for (String name : PARAMS) {
      List<String> vs = query.get(name);
      if (vs != null && vs.size() > 1) {
        return invalid("the parameter " + name + " appears twice");
      }
      if (vs != null) {
        p.put(name, vs.get(0));
      }
    }
    if (!"1".equals(p.get("v"))) {
      return invalid("v is not 1");
    }
    long exp = parseDecimal(p.getOrDefault("exp", ""));
    if (!p.containsKey("key") || exp < 0 || !p.containsKey("kid") || !p.containsKey("sig")) {
      return invalid("key, exp, kid and sig are required");
    }
    boolean has = false;
    Upload upload = null;
    int partNumber = 0;
    if (method.equals("GET")) {
      if (p.containsKey("ct") || p.containsKey("len") || p.containsKey("upload") || p.containsKey("part")) {
        return invalid("a read URL carries no ct, len, upload or part");
      }
    } else if (p.containsKey("dl") || !p.containsKey("len")) {
      return invalid("a write URL carries len and no dl");
    } else if (p.containsKey("upload") && p.containsKey("part") && !p.containsKey("ct")) {
      long n = parseDecimal(p.getOrDefault("part", ""));
      if (n < 1 || n > ObjectStoreCapabilities.MAX_PARTS) {
        return invalid("part is not a part number");
      }
      upload = new Upload(p.getOrDefault("key", ""), p.getOrDefault("upload", ""));
      partNumber = (int) n;
      has = true;
    } else if (!(p.containsKey("ct") && !p.containsKey("upload") && !p.containsKey("part"))) {
      return invalid("a write URL carries either ct, or upload and part");
    }
    long size = 0;
    if (method.equals("PUT")) {
      size = parseDecimal(p.getOrDefault("len", ""));
      if (size < 1) {
        return invalid("len is not a length of at least 1");
      }
    }
    SigningKey key = null;
    for (SigningKey k : keys) {
      if (k.kid.equals(p.get("kid"))) {
        key = k;
      }
    }
    if (key == null) {
      return invalid("kid names no signing key of this application");
    }
    String sigText = p.getOrDefault("sig", "");
    byte[] sent;
    try {
      if (sigText.indexOf('=') >= 0) {
        throw new IllegalArgumentException("padding");
      }
      sent = Base64.getUrlDecoder().decode(sigText);
    } catch (IllegalArgumentException e) {
      return invalid("sig is not base64url");
    }
    Fields f =
        new Fields(
            p.getOrDefault("key", ""),
            exp,
            p.getOrDefault("ct", ""),
            p.getOrDefault("len", ""),
            p.getOrDefault("dl", ""),
            p.getOrDefault("upload", ""),
            p.getOrDefault("part", ""));
    if (!MessageDigest.isEqual(sent, key.mac(method, store, f))) {
      return invalid("the signature does not match");
    }
    Instant expiry = Instant.ofEpochSecond(exp);
    if (!clock.instant().isBefore(expiry)) {
      return new SignedUrlCheck.Expired(expiry);
    }
    ObjectStore target = routed.apply(store);
    if (target == null) {
      return invalid("the store is not served by the signed routes");
    }
    SignedRequest out =
        new SignedRequest(target, method, f.key(), f.contentType(), size, f.download(), has ? upload : null, partNumber);
    String problem = checkSigned(out);
    return problem == null ? new SignedUrlCheck.Allowed(out) : invalid(problem);
  }

  private static SignedUrlCheck invalid(String reason) {
    return new SignedUrlCheck.Invalid(reason);
  }

  /** The fields of a verified URL held to their own rules again (contract 13.3 step 7). */
  private static @Nullable String checkSigned(SignedRequest r) {
    try {
      ObjectKeys.check(r.key());
      ObjectStoreCapabilities.checkDownloadName(r.downloadName());
      Upload up = r.upload();
      if (up != null) {
        ObjectStoreCapabilities.checkUpload(up);
        return null;
      }
      if (r.method().equals("PUT") && r.contentType().isEmpty()) {
        return "ct is empty";
      }
      StoredObject.checkContentType(r.contentType());
      return null;
    } catch (IllegalArgumentException e) {
      return String.valueOf(e.getMessage());
    }
  }

  /** A decimal number as the contract writes one: digits only, no leading zero; -1 when it is not one. */
  static long parseDecimal(String s) {
    if (s.isEmpty() || s.length() > 18 || (s.length() > 1 && s.charAt(0) == '0')) {
      return -1;
    }
    for (int i = 0; i < s.length(); i++) {
      if (s.charAt(i) < '0' || s.charAt(i) > '9') {
        return -1;
      }
    }
    return Long.parseLong(s);
  }

  /**
   * Parses a query string as Go's {@code url.ParseQuery} does: {@code &}-separated, {@code +} a
   * space, {@code %XX} escapes; null when it is malformed (a bad escape, a {@code ;}).
   */
  static @Nullable Map<String, List<String>> parseQuery(String raw) {
    Map<String, List<String>> out = new HashMap<>();
    for (String part : raw.split("&", -1)) {
      if (part.indexOf(';') >= 0) {
        return null;
      }
      if (part.isEmpty()) {
        continue;
      }
      int eq = part.indexOf('=');
      String name = unescape(eq < 0 ? part : part.substring(0, eq));
      String value = unescape(eq < 0 ? "" : part.substring(eq + 1));
      if (name == null || value == null) {
        return null;
      }
      out.computeIfAbsent(name, n -> new ArrayList<>()).add(value);
    }
    return out;
  }

  private static @Nullable String unescape(String s) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c == '+') {
        out.write(' ');
      } else if (c == '%') {
        if (i + 2 >= s.length()) {
          return null;
        }
        int hi = Character.digit(s.charAt(i + 1), 16);
        int lo = Character.digit(s.charAt(i + 2), 16);
        if (hi < 0 || lo < 0) {
          return null;
        }
        out.write(hi << 4 | lo);
        i += 2;
      } else {
        byte[] bytes = String.valueOf(c).getBytes(StandardCharsets.UTF_8);
        out.write(bytes, 0, bytes.length);
      }
    }
    return out.toString(StandardCharsets.UTF_8);
  }
}
