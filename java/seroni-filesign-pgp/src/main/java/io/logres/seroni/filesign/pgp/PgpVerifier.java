package io.logres.seroni.filesign.pgp;

import io.logres.seroni.filesign.FileSignException;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import org.bouncycastle.bcpg.ArmoredInputStream;
import org.bouncycastle.bcpg.HashAlgorithmTags;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.bouncycastle.openpgp.PGPCompressedData;
import org.bouncycastle.openpgp.PGPException;
import org.bouncycastle.openpgp.PGPLiteralData;
import org.bouncycastle.openpgp.PGPOnePassSignature;
import org.bouncycastle.openpgp.PGPOnePassSignatureList;
import org.bouncycastle.openpgp.PGPPublicKey;
import org.bouncycastle.openpgp.PGPPublicKeyRing;
import org.bouncycastle.openpgp.PGPPublicKeyRingCollection;
import org.bouncycastle.openpgp.PGPSignature;
import org.bouncycastle.openpgp.PGPSignatureList;
import org.bouncycastle.openpgp.PGPUtil;
import org.bouncycastle.openpgp.jcajce.JcaPGPObjectFactory;
import org.bouncycastle.openpgp.operator.jcajce.JcaKeyFingerprintCalculator;
import org.bouncycastle.openpgp.operator.jcajce.JcaPGPContentVerifierBuilderProvider;

/**
 * OpenPGP (RFC 4880 / 9580) detached ({@code .asc} / {@code .sig}) and clearsigned/inline signed
 * file verifier using explicit pinned public keys.
 */
public final class PgpVerifier {

  public static final int MAX_DETACHED_BYTES = 256 * 1024;
  public static final int DEFAULT_MAX_INLINE_BYTES = 64 * 1024 * 1024;
  private static final BouncyCastleProvider BC = new BouncyCastleProvider();

  private PgpVerifier() {}

  public record VerifyOptions(
      PGPPublicKeyRingCollection keyRing,
      List<String> allowedFingerprints,
      boolean allowLegacySha1,
      int maxInlineBytes) {
    public VerifyOptions {
      allowedFingerprints = List.copyOf(allowedFingerprints);
    }
  }

  public record Verified(
      String fingerprint, String keyId, List<String> identities, boolean inline) {}

  public record InlineResult(Verified verified, byte[] payload) {}

  public static PGPPublicKeyRingCollection parseKeyRing(byte[] keyBytes) {
    if (keyBytes.length == 0) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty PGP key");
    }
    try (InputStream in = PGPUtil.getDecoderStream(new ByteArrayInputStream(keyBytes))) {
      PGPPublicKeyRingCollection col =
          new PGPPublicKeyRingCollection(in, new JcaKeyFingerprintCalculator());
      if (col.size() == 0) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "PGP key ring is empty");
      }
      return col;
    } catch (IOException | PGPException e) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "parse PGP key ring", e);
    }
  }

  public static Verified verifyDetached(byte[] sigBytes, InputStream payload, VerifyOptions opts)
      throws IOException {
    if (sigBytes.length == 0) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty detached signature");
    }
    if (sigBytes.length > MAX_DETACHED_BYTES) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "detached PGP signature exceeds limit");
    }
    try (InputStream decoder = PGPUtil.getDecoderStream(new ByteArrayInputStream(sigBytes))) {
      JcaPGPObjectFactory factory = new JcaPGPObjectFactory(decoder);
      Object obj = factory.nextObject();
      if (obj instanceof PGPCompressedData comp) {
        factory = new JcaPGPObjectFactory(comp.getDataStream());
        obj = factory.nextObject();
      }
      if (!(obj instanceof PGPSignatureList sigList) || sigList.isEmpty()) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "no OpenPGP signature packet found");
      }
      PGPSignature sig = sigList.get(0);
      checkHash(sig.getHashAlgorithm(), opts.allowLegacySha1());
      PGPPublicKey key = opts.keyRing().getPublicKey(sig.getKeyID());
      if (key == null) {
        throw new FileSignException(
            FileSignException.REASON_UNTRUSTED_SIGNER, "PGP signature from unknown key");
      }
      sig.init(new JcaPGPContentVerifierBuilderProvider().setProvider(BC), key);
      byte[] buf = new byte[32 * 1024];
      int n;
      while ((n = payload.read(buf)) != -1) {
        sig.update(buf, 0, n);
      }
      if (!sig.verify()) {
        throw new FileSignException(
            FileSignException.REASON_INVALID_SIGNATURE, "PGP detached signature invalid");
      }
      return buildVerified(opts.keyRing().getPublicKeyRing(sig.getKeyID()), false, opts);
    } catch (PGPException e) {
      throw new FileSignException(FileSignException.REASON_INVALID_SIGNATURE, "PGP verify failed", e);
    }
  }

  public static InlineResult verifyInline(byte[] signedBytes, VerifyOptions opts)
      throws IOException {
    int maxBytes = opts.maxInlineBytes() > 0 ? opts.maxInlineBytes() : DEFAULT_MAX_INLINE_BYTES;
    if (signedBytes.length == 0) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty inline PGP message");
    }
    if (signedBytes.length > maxBytes) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "inline PGP message exceeds limit");
    }
    String head =
        new String(
                signedBytes,
                0,
                Math.min(signedBytes.length, 64),
                StandardCharsets.US_ASCII)
            .trim();
    if (head.startsWith("-----BEGIN PGP SIGNED MESSAGE-----")) {
      return verifyClearsigned(signedBytes, opts);
    }
    return verifyBinaryInline(signedBytes, maxBytes, opts);
  }

  private static InlineResult verifyClearsigned(byte[] signedBytes, VerifyOptions opts)
      throws IOException {
    // Reject unsigned trailing bytes after -----END PGP SIGNATURE-----.
    String full = new String(signedBytes, StandardCharsets.UTF_8);
    String endMarker = "-----END PGP SIGNATURE-----";
    int endIdx = full.indexOf(endMarker);
    if (endIdx < 0) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "missing END PGP SIGNATURE");
    }
    String trailing = full.substring(endIdx + endMarker.length()).trim();
    if (!trailing.isEmpty()) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "unsigned trailing data after clearsigned message");
    }

    try (ArmoredInputStream aIn = new ArmoredInputStream(new ByteArrayInputStream(signedBytes))) {
      ByteArrayOutputStream rawText = new ByteArrayOutputStream();
      ByteArrayOutputStream lineBuf = new ByteArrayOutputStream();
      List<byte[]> lines = new ArrayList<>();
      int ch;
      while ((ch = aIn.read()) >= 0 && aIn.isClearText()) {
        if (ch == '\r') {
          continue;
        }
        if (ch == '\n') {
          lines.add(lineBuf.toByteArray());
          lineBuf.reset();
        } else {
          lineBuf.write(ch);
        }
      }
      if (lineBuf.size() > 0) {
        lines.add(lineBuf.toByteArray());
      }
      for (int i = 0; i < lines.size(); i++) {
        rawText.write(lines.get(i));
        if (i + 1 < lines.size()) {
          rawText.write('\n');
        }
      }

      JcaPGPObjectFactory factory = new JcaPGPObjectFactory(aIn);
      Object obj = factory.nextObject();
      if (!(obj instanceof PGPSignatureList sigList) || sigList.isEmpty()) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "missing signature block in clearsigned message");
      }
      PGPSignature sig = sigList.get(0);
      checkHash(sig.getHashAlgorithm(), opts.allowLegacySha1());
      PGPPublicKey key = opts.keyRing().getPublicKey(sig.getKeyID());
      if (key == null) {
        throw new FileSignException(
            FileSignException.REASON_UNTRUSTED_SIGNER, "clearsigned PGP signature from unknown key");
      }
      sig.init(new JcaPGPContentVerifierBuilderProvider().setProvider(BC), key);
      // RFC 4880 §7.1: trim trailing whitespace per line and join with CRLF (no trailing CRLF).
      for (int i = 0; i < lines.size(); i++) {
        byte[] line = trimTrailingWhitespace(lines.get(i));
        sig.update(line);
        if (i + 1 < lines.size()) {
          sig.update((byte) '\r');
          sig.update((byte) '\n');
        }
      }
      if (!sig.verify()) {
        throw new FileSignException(
            FileSignException.REASON_INVALID_SIGNATURE, "clearsigned PGP signature invalid");
      }
      Verified v = buildVerified(opts.keyRing().getPublicKeyRing(sig.getKeyID()), true, opts);
      return new InlineResult(v, rawText.toByteArray());
    } catch (PGPException e) {
      throw new FileSignException(
          FileSignException.REASON_INVALID_SIGNATURE, "clearsigned PGP verify failed", e);
    }
  }

  private static InlineResult verifyBinaryInline(
      byte[] signedBytes, int maxBytes, VerifyOptions opts) throws IOException {
    try (InputStream decoder = PGPUtil.getDecoderStream(new ByteArrayInputStream(signedBytes))) {
      JcaPGPObjectFactory factory = new JcaPGPObjectFactory(decoder);
      JcaPGPObjectFactory outerFactory = null;
      Object obj = factory.nextObject();
      if (obj instanceof PGPCompressedData comp) {
        outerFactory = factory;
        factory = new JcaPGPObjectFactory(comp.getDataStream());
        obj = factory.nextObject();
      }
      if (!(obj instanceof PGPOnePassSignatureList opsList) || opsList.isEmpty()) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "PGP message is not signed");
      }
      PGPOnePassSignature ops = opsList.get(0);
      checkHash(ops.getHashAlgorithm(), opts.allowLegacySha1());
      PGPPublicKey key = opts.keyRing().getPublicKey(ops.getKeyID());
      if (key == null) {
        throw new FileSignException(
            FileSignException.REASON_UNTRUSTED_SIGNER, "inline PGP signature from unknown key");
      }
      ops.init(new JcaPGPContentVerifierBuilderProvider().setProvider(BC), key);

      Object next = factory.nextObject();
      if (!(next instanceof PGPLiteralData ld)) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "expected literal data packet");
      }
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      try (InputStream in = ld.getInputStream()) {
        byte[] buf = new byte[32 * 1024];
        int n;
        while ((n = in.read(buf)) != -1) {
          if (out.size() + n > maxBytes) {
            throw new FileSignException(
                FileSignException.REASON_ENVELOPE_TOO_LARGE, "PGP plaintext exceeds max size");
          }
          ops.update(buf, 0, n);
          out.write(buf, 0, n);
        }
      }
      Object sigObj = factory.nextObject();
      if (!(sigObj instanceof PGPSignatureList sigList) || sigList.isEmpty()) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "missing trailing signature packet");
      }
      PGPSignature sig = sigList.get(0);
      checkHash(sig.getHashAlgorithm(), opts.allowLegacySha1());
      if (!ops.verify(sig)) {
        throw new FileSignException(
            FileSignException.REASON_INVALID_SIGNATURE, "inline PGP signature invalid");
      }
      if (factory.nextObject() != null
          || (outerFactory != null && outerFactory.nextObject() != null)) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED,
            "unexpected trailing packet after inline PGP signature");
      }
      Verified v = buildVerified(opts.keyRing().getPublicKeyRing(ops.getKeyID()), true, opts);
      return new InlineResult(v, out.toByteArray());
    } catch (PGPException e) {
      throw new FileSignException(
          FileSignException.REASON_INVALID_SIGNATURE, "inline PGP verify failed", e);
    }
  }

  private static void checkHash(int hashAlg, boolean allowSha1) {
    boolean ok =
        hashAlg == HashAlgorithmTags.SHA256
            || hashAlg == HashAlgorithmTags.SHA384
            || hashAlg == HashAlgorithmTags.SHA512
            || (hashAlg == HashAlgorithmTags.SHA1 && allowSha1);
    if (!ok) {
      throw new FileSignException(
          FileSignException.REASON_UNSUPPORTED_ALG,
          "unsupported or weak PGP hash algorithm: " + hashAlg);
    }
  }

  private static Verified buildVerified(
      PGPPublicKeyRing ring, boolean inline, VerifyOptions opts) {
    PGPPublicKey primary = ring.getPublicKey();
    String fp = HexFormat.of().formatHex(primary.getFingerprint()).toLowerCase(Locale.ROOT);
    if (!opts.allowedFingerprints().isEmpty()) {
      boolean matched = false;
      for (String want : opts.allowedFingerprints()) {
        String norm = want.replace(" ", "").trim().toLowerCase(Locale.ROOT);
        if (norm.equals(fp)) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        throw new FileSignException(
            FileSignException.REASON_PIN_MISMATCH, "PGP fingerprint not pinned: " + fp);
      }
    }
    List<String> ids = new ArrayList<>();
    Iterator<String> it = primary.getUserIDs();
    while (it.hasNext()) {
      ids.add(it.next());
    }
    String keyId = String.format("%016X", primary.getKeyID());
    return new Verified(fp, keyId, List.copyOf(ids), inline);
  }

  private static byte[] trimTrailingWhitespace(byte[] line) {
    int end = line.length;
    while (end > 0 && (line[end - 1] == ' ' || line[end - 1] == '\t')) {
      end--;
    }
    return Arrays.copyOf(line, end);
  }
}
