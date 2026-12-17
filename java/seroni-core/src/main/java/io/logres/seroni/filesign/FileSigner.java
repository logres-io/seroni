package io.logres.seroni.filesign;

import static io.logres.seroni.filesign.FileSignKeys.ALG_ML_DSA_65;
import static io.logres.seroni.filesign.FileSignKeys.JSON;
import static io.logres.seroni.filesign.FileSignKeys.ML_DSA_65_SIG_BYTES;
import static io.logres.seroni.filesign.FileSignKeys.decodeB64;
import static io.logres.seroni.filesign.FileSignKeys.encodeB64;
import static io.logres.seroni.filesign.FileSignKeys.isAllowedAlg;
import static io.logres.seroni.filesign.FileSignKeys.isClassicalAlg;
import static io.logres.seroni.filesign.FileSignKeys.isValidKid;

import io.logres.seroni.filesign.FileSignKeys.KeySource;
import io.logres.seroni.filesign.FileSignKeys.PublicKeyEntry;
import io.logres.seroni.filesign.FileSignKeys.SigningKey;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import java.util.zip.ZipOutputStream;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;

/**
 * Streaming signer and verifier for {@code fc-file-sig/v1} manifests (single-file, multi-file,
 * signed ZIP bundles, detached sidecars, and HTTP headers).
 */
public final class FileSigner {

  public static final String VERSION = "fc-file-sig/v1";
  private static final byte[] DOMAIN_PREFIX =
      (VERSION + "\0").getBytes(StandardCharsets.US_ASCII);
  public static final String ZIP_MANIFEST_PATH = "META-INF/signature.fcsig.json";
  public static final String WELL_KNOWN_KEYS_PATH = "/.well-known/file-signing-keys.json";
  public static final String HEADER_CONTENT_DIGEST = "Content-Digest";
  public static final String HEADER_SIGNATURE_MANIFEST = "X-FC-Signature-Manifest";
  public static final int MAX_ENVELOPE_BYTES = 256 * 1024;
  public static final int MAX_HEADER_MANIFEST_BYTES = 12 * 1024;
  public static final int MAX_PATH_LEN = 512;
  public static final int MAX_SIGNATURES = 16;
  private static final int MAX_ENCODED_MANIFEST_HEADER_LEN =
      (int) (((long) MAX_ENVELOPE_BYTES * 4 + 2) / 3);

  private FileSigner() {}

  /** Signature policy enforced by the verifier. */
  public enum Policy {
    /** Default: at least one valid EdDSA or RS256 signature. */
    CLASSICAL,
    /** Opt-in: at least one valid classical signature AND at least one valid ML-DSA-65 signature. */
    HYBRID,
    /** Opt-in: at least one valid ML-DSA-65 signature. */
    PQ;

    public static Policy parse(@Nullable String s) {
      if (s == null || s.isBlank() || s.equalsIgnoreCase("classical")) {
        return CLASSICAL;
      }
      if (s.equalsIgnoreCase("hybrid")) {
        return HYBRID;
      }
      if (s.equalsIgnoreCase("pq")) {
        return PQ;
      }
      throw new FileSignException(FileSignException.REASON_MALFORMED, "unknown policy: " + s);
    }
  }

  public record FileInput(String path, String contentType, InputStream stream) {}

  public record FileDigest(
      String path, String sha256, String sha512, long sizeBytes, @Nullable String contentType) {}

  public record SignOptions(
      String issuer,
      Instant issuedAt,
      @Nullable String clientId,
      @Nullable String purpose,
      Map<String, String> metadata) {
    public SignOptions {
      metadata = Map.copyOf(metadata);
    }
  }

  public record VerifyOptions(
      Policy policy,
      @Nullable String expectedIssuer,
      @Nullable String expectedClientId,
      @Nullable String expectedPurpose,
      boolean strictAllSignatures) {
    public static VerifyOptions classical() {
      return new VerifyOptions(Policy.CLASSICAL, null, null, null, false);
    }
  }

  public record VerifiedSignature(String alg, String kid) {}

  public record VerifiedPayload(
      String version,
      String issuer,
      Instant issuedAt,
      @Nullable String clientId,
      @Nullable String purpose,
      List<FileDigest> files,
      Map<String, String> metadata) {}

  public record VerifiedManifest(
      VerifiedPayload payload, List<VerifiedSignature> signatures, boolean hybrid) {}

  @FunctionalInterface
  public interface FileOpener {
    InputStream open(String path) throws IOException;
  }

  public static void validatePath(String path) {
    if (path.isEmpty() || path.length() > MAX_PATH_LEN) {
      throw new FileSignException(FileSignException.REASON_INVALID_PATH, "path length out of range");
    }
    if (path.equals(ZIP_MANIFEST_PATH)) {
      throw new FileSignException(
          FileSignException.REASON_INVALID_PATH, "reserved manifest path: " + path);
    }
    if (path.startsWith("/") || path.endsWith("/") || path.indexOf('\\') >= 0) {
      throw new FileSignException(
          FileSignException.REASON_INVALID_PATH, "unsafe path: " + path);
    }
    int start = 0;
    while (start <= path.length()) {
      int slash = path.indexOf('/', start);
      String seg = slash < 0 ? path.substring(start) : path.substring(start, slash);
      if (seg.isEmpty() || seg.equals(".") || seg.equals("..")) {
        throw new FileSignException(
            FileSignException.REASON_INVALID_PATH, "disallowed path segment: " + path);
      }
      for (int i = 0; i < seg.length(); i++) {
        char c = seg.charAt(i);
        boolean ok =
            (c >= 'a' && c <= 'z')
                || (c >= 'A' && c <= 'Z')
                || (c >= '0' && c <= '9')
                || c == '.'
                || c == '_'
                || c == '-';
        if (!ok) {
          throw new FileSignException(
              FileSignException.REASON_INVALID_PATH, "disallowed char in path: " + path);
        }
      }
      if (slash < 0) {
        break;
      }
      start = slash + 1;
    }
  }

  /** Streams {@code in} once and computes SHA-256, SHA-512, and exact byte length. */
  public static FileDigest digestStream(
      String path, @Nullable String contentType, InputStream in) throws IOException {
    validatePath(path);
    MessageDigest md256 = digest("SHA-256");
    MessageDigest md512 = digest("SHA-512");
    byte[] buf = new byte[32 * 1024];
    long total = 0;
    int n;
    while ((n = in.read(buf)) != -1) {
      md256.update(buf, 0, n);
      md512.update(buf, 0, n);
      total += n;
    }
    return new FileDigest(
        path, encodeB64(md256.digest()), encodeB64(md512.digest()), total, contentType);
  }

  public static byte[] signDigests(
      List<SigningKey> signers, List<FileDigest> digests, SignOptions opts) {
    if (signers.isEmpty()) {
      throw new IllegalArgumentException("at least one signing key is required");
    }
    if (signers.size() > MAX_SIGNATURES) {
      throw new IllegalArgumentException("too many signing keys (max " + MAX_SIGNATURES + ")");
    }
    Set<String> seenSignerKids = new HashSet<>();
    for (SigningKey k : signers) {
      if (!seenSignerKids.add(k.kid())) {
        throw new IllegalArgumentException("duplicate signing key kid: " + k.kid());
      }
    }
    if (digests.isEmpty()) {
      throw new IllegalArgumentException("at least one file digest is required");
    }
    if (opts.issuer().isEmpty()) {
      throw new IllegalArgumentException("issuer is required");
    }
    Set<String> seen = new HashSet<>();
    List<Map<String, Object>> filesList = new ArrayList<>(digests.size());
    for (FileDigest d : digests) {
      validatePath(d.path());
      if (!seen.add(d.path())) {
        throw new IllegalArgumentException("duplicate path: " + d.path());
      }
      Map<String, Object> fm = new LinkedHashMap<>();
      fm.put("path", d.path());
      fm.put("sha256", d.sha256());
      fm.put("sha512", d.sha512());
      fm.put("sizeBytes", d.sizeBytes());
      if (d.contentType() != null && !d.contentType().isEmpty()) {
        fm.put("contentType", d.contentType());
      }
      filesList.add(fm);
    }

    Map<String, Object> payload = new LinkedHashMap<>();
    payload.put("version", VERSION);
    payload.put("issuer", opts.issuer());
    payload.put("issuedAt", opts.issuedAt().toString());
    if (opts.clientId() != null && !opts.clientId().isEmpty()) {
      payload.put("clientId", opts.clientId());
    }
    if (opts.purpose() != null && !opts.purpose().isEmpty()) {
      payload.put("purpose", opts.purpose());
    }
    payload.put("files", filesList);
    if (!opts.metadata().isEmpty()) {
      payload.put("metadata", opts.metadata());
    }

    byte[] payloadBytes = JSON.writeValueAsBytes(payload);
    byte[] signingInput = new byte[DOMAIN_PREFIX.length + payloadBytes.length];
    System.arraycopy(DOMAIN_PREFIX, 0, signingInput, 0, DOMAIN_PREFIX.length);
    System.arraycopy(payloadBytes, 0, signingInput, DOMAIN_PREFIX.length, payloadBytes.length);

    List<Map<String, Object>> sigs = new ArrayList<>(signers.size());
    for (SigningKey k : signers) {
      byte[] rawSig = k.signMessage(signingInput);
      Map<String, Object> sm = new LinkedHashMap<>();
      sm.put("alg", k.alg());
      sm.put("kid", k.kid());
      sm.put("sig", encodeB64(rawSig));
      sigs.add(sm);
    }

    Map<String, Object> env = new LinkedHashMap<>();
    env.put("version", VERSION);
    env.put("payloadCanonical", encodeB64(payloadBytes));
    env.put("signatures", sigs);
    byte[] envBytes = JSON.writeValueAsBytes(env);
    if (envBytes.length > MAX_ENVELOPE_BYTES) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE,
          "envelope exceeds " + MAX_ENVELOPE_BYTES + " bytes");
    }
    return envBytes;
  }

  /**
   * Streams one or more files directly into a ZIP archive while computing SHA-256 and SHA-512 in a
   * single pass, then writes {@code META-INF/signature.fcsig.json}.
   */
  public static byte[] writeSignedZip(
      OutputStream out, List<SigningKey> signers, List<FileInput> files, SignOptions opts)
      throws IOException {
    if (files.isEmpty()) {
      throw new IllegalArgumentException("at least one file is required");
    }
    List<FileDigest> digests = new ArrayList<>(files.size());
    Set<String> seen = new HashSet<>();
    try (ZipOutputStream zos = new ZipOutputStream(out)) {
      byte[] buf = new byte[32 * 1024];
      for (FileInput f : files) {
        validatePath(f.path());
        if (!seen.add(f.path())) {
          throw new IllegalArgumentException("duplicate path: " + f.path());
        }
        ZipEntry entry = new ZipEntry(f.path());
        entry.setTime(opts.issuedAt().toEpochMilli());
        zos.putNextEntry(entry);
        MessageDigest md256 = digest("SHA-256");
        MessageDigest md512 = digest("SHA-512");
        long total = 0;
        int n;
        while ((n = f.stream().read(buf)) != -1) {
          zos.write(buf, 0, n);
          md256.update(buf, 0, n);
          md512.update(buf, 0, n);
          total += n;
        }
        zos.closeEntry();
        digests.add(
            new FileDigest(
                f.path(),
                encodeB64(md256.digest()),
                encodeB64(md512.digest()),
                total,
                f.contentType()));
      }
      byte[] envBytes = signDigests(signers, digests, opts);
      ZipEntry manifestEntry = new ZipEntry(ZIP_MANIFEST_PATH);
      manifestEntry.setTime(opts.issuedAt().toEpochMilli());
      zos.putNextEntry(manifestEntry);
      zos.write(envBytes);
      zos.closeEntry();
      return envBytes;
    }
  }

  public static VerifiedManifest verifyEnvelope(
      KeySource keys, byte[] envelopeBytes, VerifyOptions opts) {
    if (envelopeBytes.length == 0) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty envelope");
    }
    if (envelopeBytes.length > MAX_ENVELOPE_BYTES) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE,
          "envelope exceeds " + MAX_ENVELOPE_BYTES + " bytes");
    }
    JsonNode env;
    try {
      env = JSON.readTree(envelopeBytes);
    } catch (JacksonException e) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "invalid envelope JSON", e);
    }
    String version = env.path("version").asString("");
    if (!VERSION.equals(version)) {
      throw new FileSignException(
          FileSignException.REASON_UNSUPPORTED_VERSION, "unsupported version: " + version);
    }
    String payloadCanonical = env.path("payloadCanonical").asString("");
    JsonNode sigsNode = env.path("signatures");
    if (payloadCanonical.isEmpty() || !sigsNode.isArray() || sigsNode.isEmpty()) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "missing payloadCanonical or signatures");
    }
    if (sigsNode.size() > MAX_SIGNATURES) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED,
          "envelope has " + sigsNode.size() + " signatures (max " + MAX_SIGNATURES + ")");
    }
    byte[] payloadBytes = decodeB64(payloadCanonical);
    byte[] signingInput = new byte[DOMAIN_PREFIX.length + payloadBytes.length];
    System.arraycopy(DOMAIN_PREFIX, 0, signingInput, 0, DOMAIN_PREFIX.length);
    System.arraycopy(payloadBytes, 0, signingInput, DOMAIN_PREFIX.length, payloadBytes.length);

    List<VerifiedSignature> verified = new ArrayList<>();
    Set<String> seenKids = new HashSet<>();
    boolean hasClassical = false;
    boolean hasPQ = false;

    for (JsonNode sigNode : sigsNode) {
      String alg = sigNode.path("alg").asString("");
      String kid = sigNode.path("kid").asString("");
      String sigStr = sigNode.path("sig").asString("");
      if (!isAllowedAlg(alg)) {
        throw new FileSignException(
            FileSignException.REASON_UNSUPPORTED_ALG, "unsupported alg: " + alg);
      }
      if (!isValidKid(kid)) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "invalid kid: " + kid);
      }
      if (!seenKids.add(kid)) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "duplicate kid in signatures: " + kid);
      }
      byte[] sigBytes = decodeB64(sigStr);
      if (ALG_ML_DSA_65.equals(alg) && sigBytes.length != ML_DSA_65_SIG_BYTES) {
        throw new FileSignException(
            FileSignException.REASON_INVALID_SIGNATURE,
            "ML-DSA-65 signature length " + sigBytes.length + " != " + ML_DSA_65_SIG_BYTES);
      }
      Optional<PublicKeyEntry> pubOpt = keys.key(kid);
      if (pubOpt.isEmpty()) {
        if (opts.strictAllSignatures()) {
          throw new FileSignException(FileSignException.REASON_UNKNOWN_KEY, "unknown kid: " + kid);
        }
        continue;
      }
      PublicKeyEntry pub = pubOpt.get();
      if (!pub.alg().equals(alg)) {
        throw new FileSignException(
            FileSignException.REASON_KEY_ALG_MISMATCH,
            "kid " + kid + " has alg " + pub.alg() + ", signature claims " + alg);
      }
      if (!pub.verifyMessage(signingInput, sigBytes)) {
        throw new FileSignException(
            FileSignException.REASON_INVALID_SIGNATURE, "signature failed for " + alg + "/" + kid);
      }
      verified.add(new VerifiedSignature(alg, kid));
      if (isClassicalAlg(alg)) {
        hasClassical = true;
      } else if (ALG_ML_DSA_65.equals(alg)) {
        hasPQ = true;
      }
    }

    if (verified.isEmpty()) {
      throw new FileSignException(
          FileSignException.REASON_UNKNOWN_KEY, "no signature matched a known trusted key");
    }
    switch (opts.policy()) {
      case CLASSICAL -> {
        if (!hasClassical) {
          throw new FileSignException(
              FileSignException.REASON_POLICY_NOT_MET,
              "classical policy requires EdDSA or RS256 signature");
        }
      }
      case HYBRID -> {
        if (!hasClassical || !hasPQ) {
          throw new FileSignException(
              FileSignException.REASON_POLICY_NOT_MET,
              "hybrid policy requires both classical and ML-DSA-65 signatures");
        }
      }
      case PQ -> {
        if (!hasPQ) {
          throw new FileSignException(
              FileSignException.REASON_POLICY_NOT_MET, "pq policy requires ML-DSA-65 signature");
        }
      }
    }

    JsonNode payloadNode;
    try {
      payloadNode = JSON.readTree(payloadBytes);
    } catch (JacksonException e) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "invalid payload JSON", e);
    }
    if (!VERSION.equals(payloadNode.path("version").asString(""))) {
      throw new FileSignException(
          FileSignException.REASON_UNSUPPORTED_VERSION, "payload version mismatch");
    }
    String issuer = payloadNode.path("issuer").asString("");
    String issuedAtStr = payloadNode.path("issuedAt").asString("");
    JsonNode filesNode = payloadNode.path("files");
    if (issuer.isEmpty() || issuedAtStr.isEmpty() || !filesNode.isArray() || filesNode.isEmpty()) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "payload missing required fields");
    }
    Instant issuedAt;
    try {
      issuedAt = Instant.parse(issuedAtStr);
    } catch (RuntimeException e) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "invalid issuedAt", e);
    }

    List<FileDigest> files = new ArrayList<>();
    Set<String> seen = new HashSet<>();
    for (JsonNode fn : filesNode) {
      String path = fn.path("path").asString("");
      validatePath(path);
      if (!seen.add(path)) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "duplicate path in manifest: " + path);
      }
      long sizeBytes = fn.path("sizeBytes").asLong(-1);
      if (sizeBytes < 0) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "negative sizeBytes for " + path);
      }
      String sha256 = fn.path("sha256").asString("");
      String sha512 = fn.path("sha512").asString("");
      if (decodeB64(sha256).length != 32 || decodeB64(sha512).length != 64) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "invalid digest lengths for " + path);
      }
      String ct = fn.hasNonNull("contentType") ? fn.path("contentType").asString() : null;
      files.add(new FileDigest(path, sha256, sha512, sizeBytes, ct));
    }

    String clientId =
        payloadNode.hasNonNull("clientId") ? payloadNode.path("clientId").asString() : null;
    String purpose =
        payloadNode.hasNonNull("purpose") ? payloadNode.path("purpose").asString() : null;

    if (opts.expectedIssuer() != null && !opts.expectedIssuer().equals(issuer)) {
      throw new FileSignException(
          FileSignException.REASON_ISSUER_MISMATCH, "issuer mismatch: " + issuer);
    }
    if (opts.expectedClientId() != null && !opts.expectedClientId().equals(clientId)) {
      throw new FileSignException(
          FileSignException.REASON_CLIENT_MISMATCH, "clientId mismatch: " + clientId);
    }
    if (opts.expectedPurpose() != null && !opts.expectedPurpose().equals(purpose)) {
      throw new FileSignException(
          FileSignException.REASON_PURPOSE_MISMATCH, "purpose mismatch: " + purpose);
    }

    Map<String, String> meta = new LinkedHashMap<>();
    JsonNode metaNode = payloadNode.path("metadata");
    if (metaNode.isObject()) {
      for (Map.Entry<String, JsonNode> e : metaNode.properties()) {
        meta.put(e.getKey(), e.getValue().asString(""));
      }
    }

    return new VerifiedManifest(
        new VerifiedPayload(
            VERSION, issuer, issuedAt, clientId, purpose, List.copyOf(files), Map.copyOf(meta)),
        List.copyOf(verified),
        hasClassical && hasPQ);
  }

  public static VerifiedManifest verifyFiles(
      KeySource keys, byte[] envelopeBytes, FileOpener opener, VerifyOptions opts)
      throws IOException {
    VerifiedManifest vm = verifyEnvelope(keys, envelopeBytes, opts);
    for (FileDigest fd : vm.payload().files()) {
      try (InputStream in = opener.open(fd.path())) {
        verifyStreamAgainstDigest(in, fd);
      }
    }
    return vm;
  }

  public static VerifiedManifest verifySignedZip(
      KeySource keys, java.nio.file.Path zipPath, VerifyOptions opts) throws IOException {
    try (ZipFile zf = new ZipFile(zipPath.toFile())) {
      ZipEntry manifestEntry = null;
      Map<String, ZipEntry> entries = new HashMap<>();
      Enumeration<? extends ZipEntry> en = zf.entries();
      while (en.hasMoreElements()) {
        ZipEntry e = en.nextElement();
        String name = e.getName();
        if (ZIP_MANIFEST_PATH.equals(name)) {
          if (manifestEntry != null) {
            throw new FileSignException(
                FileSignException.REASON_MALFORMED, "duplicate manifest entry in zip");
          }
          manifestEntry = e;
          continue;
        }
        if (e.isDirectory()) {
          throw new FileSignException(
              FileSignException.REASON_UNEXPECTED_FILE, "unexpected directory entry: " + name);
        }
        validatePath(name);
        if (entries.putIfAbsent(name, e) != null) {
          throw new FileSignException(
              FileSignException.REASON_MALFORMED, "duplicate zip entry: " + name);
        }
      }
      if (manifestEntry == null) {
        throw new FileSignException(
            FileSignException.REASON_FILE_MISSING, "zip missing " + ZIP_MANIFEST_PATH);
      }
      byte[] manifestBytes;
      try (InputStream in = zf.getInputStream(manifestEntry)) {
        manifestBytes = readBounded(in, MAX_ENVELOPE_BYTES);
      }
      VerifiedManifest vm = verifyEnvelope(keys, manifestBytes, opts);
      Set<String> expectedPaths = new HashSet<>();
      for (FileDigest fd : vm.payload().files()) {
        expectedPaths.add(fd.path());
      }
      for (String name : entries.keySet()) {
        if (!expectedPaths.contains(name)) {
          throw new FileSignException(
              FileSignException.REASON_UNEXPECTED_FILE, "unsigned entry in zip: " + name);
        }
      }
      for (FileDigest fd : vm.payload().files()) {
        ZipEntry entry = entries.get(fd.path());
        if (entry == null) {
          throw new FileSignException(
              FileSignException.REASON_FILE_MISSING, "manifest entry missing from zip: " + fd.path());
        }
        try (InputStream in = zf.getInputStream(entry)) {
          verifyStreamAgainstDigestBounded(in, fd);
        }
      }
      return vm;
    }
  }

  public static String contentDigestHeader(byte[] sha256, byte[] sha512) {
    return "sha-256=:"
        + Base64.getEncoder().encodeToString(sha256)
        + ":, sha-512=:"
        + Base64.getEncoder().encodeToString(sha512)
        + ":";
  }

  public static String manifestHeader(byte[] envelopeBytes) {
    if (envelopeBytes.length == 0) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty manifest");
    }
    if (envelopeBytes.length > MAX_HEADER_MANIFEST_BYTES) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "manifest exceeds header limit");
    }
    return encodeB64(envelopeBytes);
  }

  public static byte[] parseManifestHeader(@Nullable String headerValue) {
    if (headerValue == null) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "missing manifest header");
    }
    String trimmed = headerValue.trim();
    if (trimmed.length() > MAX_ENCODED_MANIFEST_HEADER_LEN) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "manifest exceeds limit");
    }
    byte[] raw = decodeB64(trimmed);
    if (raw.length > MAX_ENVELOPE_BYTES) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "manifest exceeds limit");
    }
    return raw;
  }

  private static void verifyStreamAgainstDigest(InputStream in, FileDigest want) throws IOException {
    MessageDigest md256 = digest("SHA-256");
    MessageDigest md512 = digest("SHA-512");
    byte[] buf = new byte[32 * 1024];
    long total = 0;
    int n;
    while ((n = in.read(buf)) != -1) {
      md256.update(buf, 0, n);
      md512.update(buf, 0, n);
      total += n;
    }
    compareDigests(want, total, md256.digest(), md512.digest());
  }

  private static void verifyStreamAgainstDigestBounded(InputStream in, FileDigest want)
      throws IOException {
    MessageDigest md256 = digest("SHA-256");
    MessageDigest md512 = digest("SHA-512");
    byte[] buf = new byte[32 * 1024];
    long total = 0;
    long limit = want.sizeBytes() + 1;
    int n;
    while ((n = in.read(buf)) != -1) {
      md256.update(buf, 0, n);
      md512.update(buf, 0, n);
      total += n;
      if (total > limit) {
        throw new FileSignException(
            FileSignException.REASON_SIZE_MISMATCH, want.path() + " exceeds declared size");
      }
    }
    compareDigests(want, total, md256.digest(), md512.digest());
  }

  private static void compareDigests(
      FileDigest want, long gotSize, byte[] got256, byte[] got512) {
    if (gotSize != want.sizeBytes()) {
      throw new FileSignException(
          FileSignException.REASON_SIZE_MISMATCH,
          want.path() + ": got " + gotSize + " bytes, want " + want.sizeBytes());
    }
    byte[] want256 = decodeB64(want.sha256());
    byte[] want512 = decodeB64(want.sha512());
    if (!MessageDigest.isEqual(got256, want256) || !MessageDigest.isEqual(got512, want512)) {
      throw new FileSignException(
          FileSignException.REASON_DIGEST_MISMATCH,
          want.path() + ": digest does not match signed manifest");
    }
  }

  private static byte[] readBounded(InputStream in, int maxBytes) throws IOException {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    byte[] buf = new byte[8192];
    int n;
    while ((n = in.read(buf)) != -1) {
      if (out.size() + n > maxBytes) {
        throw new FileSignException(
            FileSignException.REASON_ENVELOPE_TOO_LARGE, "envelope exceeds " + maxBytes + " bytes");
      }
      out.write(buf, 0, n);
    }
    return out.toByteArray();
  }

  private static MessageDigest digest(String alg) {
    try {
      return MessageDigest.getInstance(alg);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  static InputStream bytesStream(byte[] b) {
    return new ByteArrayInputStream(b);
  }
}
