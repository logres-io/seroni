package io.logres.seroni.filesign.pgp;

import io.logres.seroni.filesign.FileSignException;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import org.bouncycastle.bcpg.ArmoredInputStream;
import org.bouncycastle.bcpg.CompressionAlgorithmTags;
import org.bouncycastle.bcpg.HashAlgorithmTags;
import org.bouncycastle.openpgp.PGPCompressedData;
import org.bouncycastle.openpgp.PGPException;
import org.bouncycastle.openpgp.PGPLiteralData;
import org.bouncycastle.openpgp.PGPOnePassSignature;
import org.bouncycastle.openpgp.PGPOnePassSignatureList;
import org.bouncycastle.openpgp.PGPPublicKey;
import org.bouncycastle.openpgp.PGPPublicKeyRingCollection;
import org.bouncycastle.openpgp.PGPSignature;
import org.bouncycastle.openpgp.PGPSignatureList;
import org.bouncycastle.openpgp.PGPUtil;
import org.bouncycastle.openpgp.jcajce.JcaPGPObjectFactory;
import org.bouncycastle.openpgp.operator.jcajce.JcaKeyFingerprintCalculator;
import org.jspecify.annotations.Nullable;

/**
 * OpenPGP (RFC 4880 / 9580) detached ({@code .asc} / {@code .sig}) and clearsigned/inline signed
 * file verifier using explicit pinned public keys.
 */
public final class PgpVerifier {

  public static final int MAX_DETACHED_BYTES = 256 * 1024;
  public static final int DEFAULT_MAX_INLINE_BYTES = 64 * 1024 * 1024;
  private static final String SIGNATURE = "SIGNATURE";
  private static final String MESSAGE = "MESSAGE";
  private static final Pattern HASH_HEADER =
      Pattern.compile(
          "Hash:\\s*(HASH)(\\s*,\\s*(HASH))*\\s*"
              .replace("HASH", "MD5|SHA1|RIPEMD160|SHA(224|256|384|512)|SHA3-(256|512)"),
          Pattern.CASE_INSENSITIVE);

  private PgpVerifier() {}

  /**
   * @param verifyTime the time at which keys and signatures must be valid; null means now
   */
  public record VerifyOptions(
      PGPPublicKeyRingCollection keyRing,
      List<String> allowedFingerprints,
      boolean allowLegacySha1,
      int maxInlineBytes,
      @Nullable Instant verifyTime) {
    public VerifyOptions {
      allowedFingerprints = List.copyOf(allowedFingerprints);
    }

    public VerifyOptions(
        PGPPublicKeyRingCollection keyRing,
        List<String> allowedFingerprints,
        boolean allowLegacySha1,
        int maxInlineBytes) {
      this(keyRing, allowedFingerprints, allowLegacySha1, maxInlineBytes, null);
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

  /** Verifies a detached signature over the streamed payload. */
  public static Verified verifyDetached(byte[] sigBytes, InputStream payload, VerifyOptions opts)
      throws IOException {
    if (sigBytes.length > MAX_DETACHED_BYTES) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "detached PGP signature exceeds limit");
    }
    byte[] packets = isArmored(sigBytes, SIGNATURE) ? onlyArmored(sigBytes, SIGNATURE) : sigBytes;
    Pending pending = pending(chosen(packets, opts), opts);
    byte[] buf = new byte[32 * 1024];
    int n;
    while ((n = payload.read(buf)) != -1) {
      pending.signature().update(buf, 0, n);
    }
    return finish(pending, false, opts);
  }

  /** Verifies a clearsigned, armored or binary signed message; use only the payload it returns. */
  public static InlineResult verifyInline(byte[] signedBytes, VerifyOptions opts)
      throws IOException {
    int maxBytes = opts.maxInlineBytes() > 0 ? opts.maxInlineBytes() : DEFAULT_MAX_INLINE_BYTES;
    if (signedBytes.length > maxBytes) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "inline PGP message exceeds limit");
    }
    if (isArmored(signedBytes, "SIGNED MESSAGE")) {
      return verifyClearsigned(signedBytes, opts);
    }
    return verifyMessage(
        isArmored(signedBytes, MESSAGE) ? onlyArmored(signedBytes, MESSAGE) : signedBytes,
        maxBytes,
        opts);
  }

  private static InlineResult verifyClearsigned(byte[] signedBytes, VerifyOptions opts) {
    // One character for each byte, so that the text comes back exactly as it was.
    String[] lines =
        new String(signedBytes, StandardCharsets.ISO_8859_1).stripLeading().split("\r?\n", -1);
    int i = 1;
    for (; i < lines.length && !lines[i].isBlank(); i++) {
      // Nobody signed the headers: a reader could take anything else there for the text.
      if (!HASH_HEADER.matcher(lines[i]).matches()) {
        throw malformed("a header is there that is not signed", null);
      }
    }
    List<String> text = new ArrayList<>();
    for (i++; i < lines.length && !lines[i].equals("-----BEGIN PGP SIGNATURE-----"); i++) {
      String line = lines[i].startsWith("- ") ? lines[i].substring(2) : lines[i];
      // Spaces at the end of a line are not signed (RFC 9580, 7.2), so they are not returned.
      int end = line.length();
      while (end > 0 && (line.charAt(end - 1) == ' ' || line.charAt(end - 1) == '\t')) {
        end--;
      }
      text.add(line.substring(0, end));
    }
    if (i >= lines.length) {
      throw malformed("the signature below the text is missing", null);
    }
    String block = String.join("\n", Arrays.asList(lines).subList(i, lines.length));
    byte[] packets = onlyArmored(block.getBytes(StandardCharsets.ISO_8859_1), SIGNATURE);
    Pending pending = pending(chosen(packets, opts), opts);
    pending
        .signature()
        .update(String.join("\r\n", text).getBytes(StandardCharsets.ISO_8859_1));
    return new InlineResult(
        finish(pending, true, opts),
        String.join("\n", text).getBytes(StandardCharsets.ISO_8859_1));
  }

  private static void requireKeys(VerifyOptions opts) {
    if (opts.keyRing().size() == 0) {
      throw new FileSignException(FileSignException.REASON_NO_TRUST_ANCHOR, "the key ring is empty");
    }
  }

  private static InlineResult verifyMessage(byte[] bytes, int maxBytes, VerifyOptions opts) {
    requireKeys(opts);
    List<Object> packets = packets(bytes, maxBytes);
    if (packets.size() == 1 && packets.get(0) instanceof byte[] unpacked) {
      packets = packets(unpacked, maxBytes);
    }
    // Who signs, the file, and the signatures in reverse order. Every one is over the file itself;
    // the innermost counts.
    if (packets.isEmpty()
        || !(packets.get(0) instanceof PGPOnePassSignatureList signers)
        || signers.isEmpty()) {
      throw malformed("PGP message is not signed", null);
    }
    if (packets.size() != 3
        || !(packets.get(1) instanceof Literal file)
        || !(packets.get(2) instanceof PGPSignatureList signatures)
        || signatures.size() != signers.size()) {
      throw malformed("expected one file and one signature for each signer, and nothing else", null);
    }
    for (int i = 0; i < signers.size() - 1; i++) {
      if (signers.get(i).isContaining()) {
        throw invalid("a signer follows the last one");
      }
    }
    PGPOnePassSignature said = signers.get(signers.size() - 1);
    PGPSignature signature = signatures.get(0);
    checkHash(said.getHashAlgorithm(), opts.allowLegacySha1());
    checkHash(signature.getHashAlgorithm(), opts.allowLegacySha1());
    if (said.getHashAlgorithm() != signature.getHashAlgorithm()) {
      throw invalid("the signature has another hash than the message says");
    }
    List<PgpKeys.Holder> holders = PgpKeys.holders(opts.keyRing());
    if (!PgpKeys.isReadable(signature) || PgpKeys.signer(holders, signature) == null) {
      for (int i = 1; i < signatures.size(); i++) {
        if (PgpKeys.isReadable(signatures.get(i))
            && PgpKeys.signer(holders, signatures.get(i)) != null) {
          throw invalid("the innermost signer is not in the key ring");
        }
      }
      throw new FileSignException(
          FileSignException.REASON_UNTRUSTED_SIGNER, "inline PGP signature from unknown key");
    }
    if (said.getKeyID() != signature.getKeyID()) {
      throw invalid("the signature is not by the signer that the message names");
    }
    Pending pending = pending(signature, opts);
    pending.signature().update(file.bytes());
    return new InlineResult(finish(pending, true, opts), file.bytes());
  }

  /** The content of a literal data packet. */
  @SuppressWarnings("ArrayRecordComponent")
  private record Literal(byte[] bytes) {}

  /** All packets, with their contents read: a compressed one is given as its unpacked bytes. */
  private static List<Object> packets(byte[] bytes, int maxBytes) {
    List<Object> out = new ArrayList<>();
    try {
      JcaPGPObjectFactory factory = new JcaPGPObjectFactory(bytes);
      for (Object o = factory.nextObject(); o != null; o = factory.nextObject()) {
        if (o instanceof PGPLiteralData literal) {
          out.add(new Literal(read(literal.getInputStream(), maxBytes)));
        } else if (o instanceof PGPCompressedData compressed) {
          int algorithm = compressed.getAlgorithm();
          if (algorithm < CompressionAlgorithmTags.UNCOMPRESSED
              || algorithm > CompressionAlgorithmTags.ZLIB) {
            throw new FileSignException(
                FileSignException.REASON_UNSUPPORTED_ALG,
                "unsupported PGP compression algorithm: " + algorithm);
          }
          out.add(read(compressed.getDataStream(), maxBytes));
        } else {
          out.add(o);
        }
      }
      return out;
    } catch (FileSignException e) {
      throw e;
    } catch (IOException | PGPException | RuntimeException e) {
      throw malformed("read PGP packets", e);
    }
  }

  private static byte[] read(InputStream in, int maxBytes) throws IOException {
    byte[] out = in.readNBytes(maxBytes);
    if (out.length == maxBytes && in.read() != -1) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "PGP plaintext exceeds max size");
    }
    return out;
  }

  private static boolean isArmored(byte[] bytes, String kind) {
    int from = 0;
    while (from < bytes.length && bytes[from] <= ' ' && bytes[from] > 0) {
      from++;
    }
    byte[] begin = ("-----BEGIN PGP " + kind + "-----").getBytes(StandardCharsets.US_ASCII);
    return bytes.length - from >= begin.length
        && Arrays.equals(bytes, from, from + begin.length, begin, 0, begin.length);
  }

  /** Reads one armored block that nothing follows: what stands after it is not signed. */
  private static byte[] onlyArmored(byte[] bytes, String kind) {
    String text = new String(bytes, StandardCharsets.ISO_8859_1).strip();
    String end = "-----END PGP " + kind + "-----";
    int at = text.indexOf(end);
    if (at < 0 || at + end.length() != text.length()) {
      throw malformed("the armored PGP " + kind + " has no end, or something follows it", null);
    }
    try (ArmoredInputStream in =
        new ArmoredInputStream(
            new ByteArrayInputStream(text.getBytes(StandardCharsets.ISO_8859_1)))) {
      return in.readAllBytes();
    } catch (IOException | RuntimeException e) {
      throw malformed("decode armored PGP " + kind, e);
    }
  }

  /** Of several signatures the first by a key that is known. */
  private static PGPSignature chosen(byte[] bytes, VerifyOptions opts) {
    requireKeys(opts);
    List<Object> packets = packets(bytes, MAX_DETACHED_BYTES);
    if (packets.size() != 1 || !(packets.get(0) instanceof PGPSignatureList list)) {
      throw malformed("expected OpenPGP signatures and nothing else", null);
    }
    List<PgpKeys.Holder> holders = PgpKeys.holders(opts.keyRing());
    for (PGPSignature s : list) {
      if (PgpKeys.isReadable(s) && PgpKeys.signer(holders, s) != null) {
        return s;
      }
    }
    throw new FileSignException(
        FileSignException.REASON_UNTRUSTED_SIGNER, "PGP signature from unknown key");
  }

  /** A signature that waits for the bytes it is over. */
  private record Pending(PGPSignature signature, PgpKeys.Signer signer) {}

  private static Pending pending(PGPSignature signature, VerifyOptions opts) {
    PgpKeys.Signer signer = PgpKeys.signer(PgpKeys.holders(opts.keyRing()), signature);
    if (signer == null) {
      throw new FileSignException(
          FileSignException.REASON_UNTRUSTED_SIGNER, "PGP signature from unknown key");
    }
    if (!signer.usable()) {
      throw new FileSignException(
          FileSignException.REASON_UNSUPPORTED_ALG, "the PGP key is too short or not accepted");
    }
    // The other types say something about a key. Taken for one over a file, such a signature would
    // make the bytes of that key pass as a signed file.
    int type = signature.getSignatureType();
    if (type != PGPSignature.BINARY_DOCUMENT && type != PGPSignature.CANONICAL_TEXT_DOCUMENT) {
      throw invalid("the signature is not one over a file");
    }
    if (signature.getKeyAlgorithm() != signer.key().getAlgorithm()) {
      throw invalid("the signature is of another algorithm than its key");
    }
    checkHash(signature.getHashAlgorithm(), opts.allowLegacySha1());
    try {
      return new Pending(PgpKeys.started(signature, signer.key()), signer);
    } catch (PGPException | RuntimeException e) {
      throw new FileSignException(FileSignException.REASON_INVALID_SIGNATURE, "PGP verify failed", e);
    }
  }

  private static Verified finish(Pending pending, boolean inline, VerifyOptions opts) {
    boolean good;
    try {
      good = pending.signature().verify();
    } catch (PGPException | RuntimeException e) {
      throw new FileSignException(FileSignException.REASON_INVALID_SIGNATURE, "PGP verify failed", e);
    }
    if (!good) {
      throw invalid("the PGP signature is not one of this key over this file");
    }
    Instant now = opts.verifyTime() == null ? Instant.now() : opts.verifyTime();
    String objection = PgpKeys.objection(pending.signer(), pending.signature(), now);
    if (objection != null) {
      throw invalid(objection);
    }
    return buildVerified(pending.signer().holder(), inline, opts);
  }

  private static FileSignException malformed(String message, @Nullable Exception cause) {
    return cause == null
        ? new FileSignException(FileSignException.REASON_MALFORMED, message)
        : new FileSignException(FileSignException.REASON_MALFORMED, message, cause);
  }

  private static FileSignException invalid(String message) {
    return new FileSignException(FileSignException.REASON_INVALID_SIGNATURE, message);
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
      PgpKeys.Holder holder, boolean inline, VerifyOptions opts) {
    PGPPublicKey primary = holder.primary();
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
    String keyId = String.format("%016X", primary.getKeyID());
    return new Verified(fp, keyId, List.copyOf(holder.names()), inline);
  }
}
