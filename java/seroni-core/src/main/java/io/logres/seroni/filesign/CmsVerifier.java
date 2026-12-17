package io.logres.seroni.filesign;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.PublicKey;
import java.security.Signature;
import java.security.cert.CertPath;
import java.security.cert.CertPathValidator;
import java.security.cert.CertificateExpiredException;
import java.security.cert.CertificateFactory;
import java.security.cert.CertificateNotYetValidException;
import java.security.cert.PKIXParameters;
import java.security.cert.TrustAnchor;
import java.security.cert.X509Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.MGF1ParameterSpec;
import java.security.spec.PSSParameterSpec;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * Zero-dependency RFC 5652 CMS / PKCS#7 {@code SignedData} verifier for SAP SSF / STRUST ({@code
 * .p7s} detached and {@code .p7m} attached, DER/BER, PEM, or bare Base64 DER).
 *
 * <p>Trust is always explicit: callers must supply {@code pinnedCerts} (e.g. SAP STRUST self-signed
 * PSE certificates) and/or an explicit partner CA list ({@code roots}). OS system trust roots are
 * never used.
 */
public final class CmsVerifier {

  public static final int MAX_DETACHED_BYTES = 512 * 1024;
  public static final int DEFAULT_MAX_ATTACHED_BYTES = 64 * 1024 * 1024;
  private static final int MIN_RSA_BITS = 2048;
  private static final int MIN_EC_BITS = 256;
  private static final int MAX_ASN1_DEPTH = 64;

  private static final String OID_SIGNED_DATA = "1.2.840.113549.1.7.2";
  private static final String OID_CONTENT_TYPE = "1.2.840.113549.1.9.3";
  private static final String OID_MESSAGE_DIGEST = "1.2.840.113549.1.9.4";
  private static final String OID_SIGNING_TIME = "1.2.840.113549.1.9.5";
  private static final String OID_SHA1 = "1.3.14.3.2.26";
  private static final String OID_SHA256 = "2.16.840.1.101.3.4.2.1";
  private static final String OID_SHA384 = "2.16.840.1.101.3.4.2.2";
  private static final String OID_SHA512 = "2.16.840.1.101.3.4.2.3";
  private static final String OID_RSA_ENCRYPTION = "1.2.840.113549.1.1.1";
  private static final String OID_SHA1_WITH_RSA = "1.2.840.113549.1.1.5";
  private static final String OID_MGF1 = "1.2.840.113549.1.1.8";
  private static final String OID_RSASSA_PSS = "1.2.840.113549.1.1.10";
  private static final String OID_SHA256_WITH_RSA = "1.2.840.113549.1.1.11";
  private static final String OID_SHA384_WITH_RSA = "1.2.840.113549.1.1.12";
  private static final String OID_SHA512_WITH_RSA = "1.2.840.113549.1.1.13";
  private static final String OID_EC_PUBLIC_KEY = "1.2.840.10045.2.1";
  private static final String OID_ECDSA_SHA1 = "1.2.840.10045.4.1";
  private static final String OID_ECDSA_SHA256 = "1.2.840.10045.4.3.2";
  private static final String OID_ECDSA_SHA384 = "1.2.840.10045.4.3.3";
  private static final String OID_ECDSA_SHA512 = "1.2.840.10045.4.3.4";

  private CmsVerifier() {}

  public record VerifyOptions(
      List<X509Certificate> pinnedCerts,
      List<X509Certificate> roots,
      List<String> allowedCertSha256,
      @Nullable Instant verifyTime,
      boolean useSigningTime,
      boolean allowLegacySha1,
      int maxAttachedBytes) {
    public VerifyOptions {
      pinnedCerts = List.copyOf(pinnedCerts);
      roots = List.copyOf(roots);
      allowedCertSha256 = List.copyOf(allowedCertSha256);
    }
  }

  public record Verified(
      X509Certificate signer,
      String certSha256,
      String digestAlg,
      String signatureAlg,
      @Nullable Instant signingTime,
      String contentTypeOid,
      boolean attached) {}

  public record AttachedResult(Verified verified, byte[] payload) {}

  public static List<X509Certificate> parseCertificatesPem(byte[] pemBytes) {
    String text = new String(pemBytes, StandardCharsets.US_ASCII);
    List<X509Certificate> certs = new ArrayList<>();
    try {
      CertificateFactory cf = CertificateFactory.getInstance("X.509");
      int idx = 0;
      String begin = "-----BEGIN CERTIFICATE-----";
      String end = "-----END CERTIFICATE-----";
      while ((idx = text.indexOf(begin, idx)) >= 0) {
        int start = idx + begin.length();
        int stop = text.indexOf(end, start);
        if (stop < 0) {
          throw new FileSignException(FileSignException.REASON_MALFORMED, "unterminated PEM cert");
        }
        String b64 = text.substring(start, stop).replaceAll("\\s+", "");
        byte[] der = Base64.getDecoder().decode(b64);
        certs.add((X509Certificate) cf.generateCertificate(new ByteArrayInputStream(der)));
        idx = stop + end.length();
      }
    } catch (GeneralSecurityException | IllegalArgumentException e) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "parse X.509 PEM failed", e);
    }
    if (certs.isEmpty()) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "no PEM certificates found");
    }
    return certs;
  }

  public static Verified verifyDetached(
      byte[] sigInput, InputStream payload, VerifyOptions opts) throws IOException {
    if (sigInput.length == 0) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty signature");
    }
    if (sigInput.length > MAX_DETACHED_BYTES) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "detached CMS exceeds limit");
    }
    ParsedSignedData sd = decodeSignedData(sigInput);
    if (sd.eContent != null) {
      throw new FileSignException(
          FileSignException.REASON_UNEXPECTED_CONTENT,
          "CMS envelope carries embedded content; use verifyAttached");
    }
    return verifySignedData(sd, payload, false, opts);
  }

  public static AttachedResult verifyAttached(byte[] p7mInput, VerifyOptions opts)
      throws IOException {
    int maxBytes = opts.maxAttachedBytes() > 0 ? opts.maxAttachedBytes() : DEFAULT_MAX_ATTACHED_BYTES;
    if (p7mInput.length == 0) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty CMS envelope");
    }
    if (p7mInput.length > maxBytes) {
      throw new FileSignException(
          FileSignException.REASON_ENVELOPE_TOO_LARGE, "attached CMS exceeds limit");
    }
    ParsedSignedData sd = decodeSignedData(p7mInput);
    if (sd.eContent == null) {
      throw new FileSignException(
          FileSignException.REASON_MISSING_CONTENT,
          "CMS envelope has no embedded content; use verifyDetached");
    }
    byte[] content = extractOctetStringBytes(sd.eContent);
    Verified v = verifySignedData(sd, new ByteArrayInputStream(content), true, opts);
    return new AttachedResult(v, content);
  }

  private record ParsedSignedData(
      String eContentType,
      @Nullable DerNode eContent,
      List<X509Certificate> embeddedCerts,
      List<DerNode> signerInfos) {}

  private static ParsedSignedData decodeSignedData(byte[] input) {
    byte[] raw = decodeEnvelopeBytes(input);
    DerNode ci = parseDer(normalizeBerToDer(raw));
    if (ci.tag != 0x30) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "ContentInfo not SEQUENCE");
    }
    List<DerNode> ciKids = ci.children();
    if (ciKids.size() < 2) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "truncated ContentInfo");
    }
    String ctOid = readOid(ciKids.get(0));
    if (!OID_SIGNED_DATA.equals(ctOid)) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "unexpected ContentInfo OID: " + ctOid);
    }
    DerNode contentWrapper = ciKids.get(1);
    if (contentWrapper.tag != 0xA0 || contentWrapper.children().isEmpty()) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "missing SignedData [0]");
    }
    DerNode sdNode = contentWrapper.children().get(0);
    if (sdNode.tag != 0x30) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "SignedData not SEQUENCE");
    }
    List<DerNode> sdKids = sdNode.children();
    if (sdKids.size() < 4) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "truncated SignedData");
    }
    // [0] version, [1] digestAlgorithms, [2] encapContentInfo, [opt 0] certs, [opt 1] crls, last signerInfos
    DerNode eci = sdKids.get(2);
    List<DerNode> eciKids = eci.children();
    if (eciKids.isEmpty()) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty encapContentInfo");
    }
    String eContentType = readOid(eciKids.get(0));
    DerNode eContent = null;
    if (eciKids.size() >= 2 && eciKids.get(1).tag == 0xA0 && !eciKids.get(1).children().isEmpty()) {
      eContent = eciKids.get(1).children().get(0);
    }

    List<X509Certificate> embeddedCerts = new ArrayList<>();
    List<DerNode> signerInfos = List.of();
    for (int i = 3; i < sdKids.size(); i++) {
      DerNode n = sdKids.get(i);
      if (n.tag == 0xA0) {
        embeddedCerts.addAll(parseEmbeddedCerts(n));
      } else if (n.tag == 0x31) {
        signerInfos = n.children();
      }
    }
    if (signerInfos.isEmpty()) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "SignedData has no SignerInfo");
    }
    return new ParsedSignedData(eContentType, eContent, embeddedCerts, signerInfos);
  }

  private record PreparedSignature(Signature sig, String algName) {}

  private record PreparedSigner(
      DerNode sidNode,
      String jcaHash,
      @Nullable DerNode signedAttrsNode,
      DerNode sigAlgNode,
      byte[] signatureBytes,
      @Nullable X509Certificate signerCert,
      @Nullable Signature directSignature,
      @Nullable String directSigAlgName) {}

  private static Verified verifySignedData(
      ParsedSignedData sd, InputStream payload, boolean attached, VerifyOptions opts)
      throws IOException {
    if (opts.pinnedCerts().isEmpty() && opts.roots().isEmpty()) {
      throw new FileSignException(
          FileSignException.REASON_NO_TRUST_ANCHOR,
          "caller must configure pinnedCerts and/or explicit roots");
    }

    List<X509Certificate> candidates = new ArrayList<>(sd.embeddedCerts());
    candidates.addAll(opts.pinnedCerts());

    // Collect distinct digest algorithms (for SignerInfos with signedAttrs) and direct streaming
    // Signature instances (for SignerInfos without signedAttrs) for a single-pass payload read.
    Map<String, MessageDigest> hashers = new HashMap<>();
    List<Signature> directSignatures = new ArrayList<>();
    List<PreparedSigner> prepared = new ArrayList<>(sd.signerInfos().size());
    for (DerNode si : sd.signerInfos()) {
      if (si.tag != 0x30) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "SignerInfo not SEQUENCE");
      }
      List<DerNode> kids = si.children();
      if (kids.size() < 5) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "truncated SignerInfo");
      }
      DerNode sidNode = kids.get(1);
      String digestOid = readAlgOid(kids.get(2));
      String jcaHash = jcaHashFromOid(digestOid, opts.allowLegacySha1());

      int idx = 3;
      DerNode signedAttrsNode = null;
      if (idx < kids.size() && kids.get(idx).tag == 0xA0) {
        signedAttrsNode = kids.get(idx);
        idx++;
      }
      if (idx + 1 >= kids.size()) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "SignerInfo missing sigAlg or signature");
      }
      DerNode sigAlgNode = kids.get(idx);
      DerNode sigValueNode = kids.get(idx + 1);
      if (sigValueNode.tag != 0x04) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "signature not OCTET STRING");
      }
      byte[] signatureBytes = sigValueNode.content();

      if (signedAttrsNode != null) {
        hashers.computeIfAbsent(jcaHash, CmsVerifier::newMessageDigest);
        prepared.add(
            new PreparedSigner(
                sidNode, jcaHash, signedAttrsNode, sigAlgNode, signatureBytes, null, null, null));
      } else {
        X509Certificate signerCert = matchSignerCert(sidNode, candidates);
        checkSignerKeyStrength(signerCert.getPublicKey());
        PreparedSignature ps =
            initSignatureVerifier(
                signerCert.getPublicKey(), sigAlgNode, jcaHash, opts.allowLegacySha1());
        directSignatures.add(ps.sig());
        prepared.add(
            new PreparedSigner(
                sidNode,
                jcaHash,
                null,
                sigAlgNode,
                signatureBytes,
                signerCert,
                ps.sig(),
                ps.algName()));
      }
    }

    byte[] buf = new byte[32 * 1024];
    int n;
    while ((n = payload.read(buf)) != -1) {
      for (MessageDigest md : hashers.values()) {
        md.update(buf, 0, n);
      }
      for (Signature sig : directSignatures) {
        try {
          sig.update(buf, 0, n);
        } catch (GeneralSecurityException e) {
          throw new FileSignException(
              FileSignException.REASON_INVALID_SIGNATURE, "signature update error", e);
        }
      }
    }
    Map<String, byte[]> digests = new HashMap<>();
    for (Map.Entry<String, MessageDigest> e : hashers.entrySet()) {
      digests.put(e.getKey(), e.getValue().digest());
    }

    Verified first = null;
    for (PreparedSigner p : prepared) {
      Verified v = verifySignerInfo(sd, p, digests, candidates, attached, opts);
      if (first == null) {
        first = v;
      }
    }
    if (first == null) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "no SignerInfo verified");
    }
    return first;
  }

  private static Verified verifySignerInfo(
      ParsedSignedData sd,
      PreparedSigner p,
      Map<String, byte[]> digests,
      List<X509Certificate> candidates,
      boolean attached,
      VerifyOptions opts) {
    X509Certificate signerCert;
    Instant signingTime = null;
    String sigAlgName;

    if (p.signedAttrsNode() != null) {
      byte[] payloadDigest = digests.get(p.jcaHash());
      if (payloadDigest == null) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "missing computed digest");
      }
      signerCert = matchSignerCert(p.sidNode(), candidates);
      checkSignerKeyStrength(signerCert.getPublicKey());
      signingTime = verifySignedAttrs(p.signedAttrsNode(), sd.eContentType(), payloadDigest);
      byte[] setBytes = p.signedAttrsNode().fullBytes();
      setBytes[0] = 0x31; // RFC 5652 §5.4: [0] IMPLICIT -> EXPLICIT SET OF
      sigAlgName =
          verifyCryptoSignature(
              signerCert.getPublicKey(),
              p.sigAlgNode(),
              p.jcaHash(),
              setBytes,
              p.signatureBytes(),
              opts.allowLegacySha1());
    } else {
      X509Certificate directCert = p.signerCert();
      Signature directSig = p.directSignature();
      String directAlg = p.directSigAlgName();
      if (directCert == null || directSig == null || directAlg == null) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "missing direct signature verifier");
      }
      signerCert = directCert;
      sigAlgName = directAlg;
      try {
        if (!directSig.verify(p.signatureBytes())) {
          throw new FileSignException(
              FileSignException.REASON_INVALID_SIGNATURE, sigAlgName + " verification failed");
        }
      } catch (GeneralSecurityException e) {
        throw new FileSignException(
            FileSignException.REASON_INVALID_SIGNATURE, "signature verification error", e);
      }
    }

    Instant verifyTime = opts.verifyTime();
    if (verifyTime == null) {
      verifyTime =
          (opts.useSigningTime() && signingTime != null) ? signingTime : Instant.now();
    }
    verifyCertTrust(signerCert, sd.embeddedCerts(), verifyTime, opts);

    String certHex;
    try {
      certHex = HexFormat.of().formatHex(newMessageDigest("SHA-256").digest(signerCert.getEncoded()));
    } catch (GeneralSecurityException e) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "encode cert failed", e);
    }

    if (!opts.allowedCertSha256().isEmpty()) {
      boolean matched = false;
      for (String want : opts.allowedCertSha256()) {
        if (want.trim().equalsIgnoreCase(certHex)) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        throw new FileSignException(
            FileSignException.REASON_PIN_MISMATCH, "cert SHA-256 not in allowedCertSha256");
      }
    }

    return new Verified(
        signerCert, certHex, p.jcaHash(), sigAlgName, signingTime, sd.eContentType(), attached);
  }

  private static void checkSignerKeyStrength(PublicKey pub) {
    if (pub instanceof RSAPublicKey rsa) {
      if (rsa.getModulus().bitLength() < MIN_RSA_BITS) {
        throw new FileSignException(
            FileSignException.REASON_UNSUPPORTED_ALG,
            "RSA key under " + MIN_RSA_BITS + " bits");
      }
      BigInteger e = rsa.getPublicExponent();
      if (e.compareTo(BigInteger.valueOf(3)) < 0 || !e.testBit(0)) {
        throw new FileSignException(
            FileSignException.REASON_UNSUPPORTED_ALG, "invalid RSA public exponent");
      }
    } else if (pub instanceof ECPublicKey ec) {
      if (ec.getParams() == null
          || ec.getParams().getCurve().getField().getFieldSize() < MIN_EC_BITS) {
        throw new FileSignException(
            FileSignException.REASON_UNSUPPORTED_ALG,
            "ECDSA curve under " + MIN_EC_BITS + " bits");
      }
    }
  }

  private static @Nullable Instant verifySignedAttrs(
      DerNode signedAttrs, String expectedContentType, byte[] payloadDigest) {
    boolean seenCt = false;
    boolean seenMd = false;
    Instant signingTime = null;
    for (DerNode attr : signedAttrs.children()) {
      if (attr.tag != 0x30) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "signedAttr not SEQUENCE");
      }
      List<DerNode> ak = attr.children();
      if (ak.size() != 2 || ak.get(1).tag != 0x31 || ak.get(1).children().isEmpty()) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "malformed signedAttr");
      }
      String oid = readOid(ak.get(0));
      DerNode val = ak.get(1).children().get(0);
      if (OID_CONTENT_TYPE.equals(oid)) {
        if (seenCt) {
          throw new FileSignException(FileSignException.REASON_MALFORMED, "duplicate content-type");
        }
        String ct = readOid(val);
        if (!ct.equals(expectedContentType)) {
          throw new FileSignException(
              FileSignException.REASON_MALFORMED, "content-type attr mismatch");
        }
        seenCt = true;
      } else if (OID_MESSAGE_DIGEST.equals(oid)) {
        if (seenMd) {
          throw new FileSignException(
              FileSignException.REASON_MALFORMED, "duplicate message-digest");
        }
        if (val.tag != 0x04) {
          throw new FileSignException(
              FileSignException.REASON_MALFORMED, "message-digest not OCTET STRING");
        }
        if (!MessageDigest.isEqual(val.content(), payloadDigest)) {
          throw new FileSignException(
              FileSignException.REASON_DIGEST_MISMATCH, "CMS message-digest mismatch");
        }
        seenMd = true;
      } else if (OID_SIGNING_TIME.equals(oid)) {
        signingTime = parseAsn1Time(val);
      }
    }
    if (!seenCt || !seenMd) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "signedAttrs missing content-type or message-digest");
    }
    return signingTime;
  }

  private static PreparedSignature initSignatureVerifier(
      PublicKey pub, DerNode sigAlgNode, String jcaHash, boolean allowSha1) {
    String oid = readAlgOid(sigAlgNode);
    try {
      if (pub instanceof RSAPublicKey) {
        if (OID_RSASSA_PSS.equals(oid)) {
          PSSParameterSpec pssSpec = parseRsaPssParams(sigAlgNode, jcaHash, allowSha1);
          Signature sig = Signature.getInstance("RSASSA-PSS");
          sig.setParameter(pssSpec);
          sig.initVerify(pub);
          return new PreparedSignature(sig, "RSASSA-PSS");
        }
        checkRsaSigOid(oid, jcaHash, allowSha1);
        Signature sig = Signature.getInstance(rsaSigAlgName(jcaHash));
        sig.initVerify(pub);
        return new PreparedSignature(sig, "RSA-PKCS1v15");
      }
      if (pub instanceof ECPublicKey) {
        checkEcdsaSigOid(oid, jcaHash, allowSha1);
        Signature sig = Signature.getInstance(ecdsaSigAlgName(jcaHash));
        sig.initVerify(pub);
        return new PreparedSignature(sig, "ECDSA");
      }
      throw new FileSignException(
          FileSignException.REASON_UNSUPPORTED_ALG,
          "unsupported signer key type: " + pub.getAlgorithm());
    } catch (GeneralSecurityException e) {
      throw new FileSignException(
          FileSignException.REASON_INVALID_SIGNATURE, "signature verification error", e);
    }
  }

  private static String verifyCryptoSignature(
      PublicKey pub,
      DerNode sigAlgNode,
      String jcaHash,
      byte[] data,
      byte[] sigBytes,
      boolean allowSha1) {
    PreparedSignature ps = initSignatureVerifier(pub, sigAlgNode, jcaHash, allowSha1);
    try {
      ps.sig().update(data);
      if (!ps.sig().verify(sigBytes)) {
        throw new FileSignException(
            FileSignException.REASON_INVALID_SIGNATURE, ps.algName() + " verification failed");
      }
      return ps.algName();
    } catch (GeneralSecurityException e) {
      throw new FileSignException(
          FileSignException.REASON_INVALID_SIGNATURE, "signature verification error", e);
    }
  }

  private static PSSParameterSpec parseRsaPssParams(
      DerNode sigAlgNode, String jcaHash, boolean allowSha1) {
    // RFC 4055 §3.1 defaults when fields or the entire RSASSA-PSS-params SEQUENCE are omitted.
    String hashAlg = "SHA-1";
    String mgfHash = "SHA-1";
    int saltLen = 20;
    int trailerField = 1;

    List<DerNode> algKids = sigAlgNode.children();
    if (algKids.size() > 2) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "malformed RSASSA-PSS AlgorithmIdentifier");
    }
    if (algKids.size() == 2) {
      DerNode paramsNode = algKids.get(1);
      if (paramsNode.tag != 0x30) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "RSASSA-PSS parameters not SEQUENCE");
      }
      int lastTag = -1;
      for (DerNode field : paramsNode.children()) {
        if (field.tag <= lastTag) {
          throw new FileSignException(
              FileSignException.REASON_MALFORMED, "out-of-order or duplicate RSASSA-PSS param");
        }
        lastTag = field.tag;
        List<DerNode> fk = field.children();
        if (fk.size() != 1) {
          throw new FileSignException(
              FileSignException.REASON_MALFORMED, "malformed RSASSA-PSS param wrapper");
        }
        DerNode inner = fk.get(0);
        switch (field.tag) {
          case 0xA0 -> hashAlg = jcaHashFromOid(readAlgOid(inner), allowSha1);
          case 0xA1 -> {
            if (inner.tag != 0x30) {
              throw new FileSignException(
                  FileSignException.REASON_MALFORMED, "RSASSA-PSS maskGenAlgorithm not SEQUENCE");
            }
            List<DerNode> mgfKids = inner.children();
            if (mgfKids.size() != 2) {
              throw new FileSignException(
                  FileSignException.REASON_MALFORMED, "malformed RSASSA-PSS maskGenAlgorithm");
            }
            String mgfOid = readOid(mgfKids.get(0));
            if (!OID_MGF1.equals(mgfOid)) {
              throw new FileSignException(
                  FileSignException.REASON_UNSUPPORTED_ALG,
                  "unsupported RSASSA-PSS maskGenAlgorithm OID: " + mgfOid);
            }
            mgfHash = jcaHashFromOid(readAlgOid(mgfKids.get(1)), allowSha1);
          }
          case 0xA2 -> {
            if (inner.tag != 0x02) {
              throw new FileSignException(
                  FileSignException.REASON_MALFORMED, "RSASSA-PSS saltLength not INTEGER");
            }
            byte[] sb = inner.content();
            if (sb.length == 0) {
              throw new FileSignException(
                  FileSignException.REASON_MALFORMED, "empty RSASSA-PSS saltLength");
            }
            BigInteger saltBig = new BigInteger(sb);
            if (saltBig.signum() < 0
                || saltBig.compareTo(BigInteger.valueOf(Integer.MAX_VALUE)) > 0) {
              throw new FileSignException(
                  FileSignException.REASON_MALFORMED, "invalid RSASSA-PSS saltLength: " + saltBig);
            }
            saltLen = saltBig.intValueExact();
          }
          case 0xA3 -> {
            if (inner.tag != 0x02) {
              throw new FileSignException(
                  FileSignException.REASON_MALFORMED, "RSASSA-PSS trailerField not INTEGER");
            }
            byte[] tb = inner.content();
            if (tb.length == 0) {
              throw new FileSignException(
                  FileSignException.REASON_MALFORMED, "empty RSASSA-PSS trailerField");
            }
            BigInteger trailerBig = new BigInteger(tb);
            if (!BigInteger.ONE.equals(trailerBig)) {
              throw new FileSignException(
                  FileSignException.REASON_UNSUPPORTED_ALG,
                  "unsupported RSASSA-PSS trailerField: " + trailerBig);
            }
            trailerField = 1;
          }
          default ->
              throw new FileSignException(
                  FileSignException.REASON_MALFORMED,
                  "unexpected tag in RSASSA-PSS-params: 0x" + Integer.toHexString(field.tag));
        }
      }
    }

    if (!hashAlg.equals(jcaHash)) {
      throw new FileSignException(
          FileSignException.REASON_UNSUPPORTED_ALG,
          "RSASSA-PSS hashAlgorithm " + hashAlg + " does not match digestAlgorithm " + jcaHash);
    }
    if (!mgfHash.equals(jcaHash)) {
      throw new FileSignException(
          FileSignException.REASON_UNSUPPORTED_ALG,
          "RSASSA-PSS MGF1 hash " + mgfHash + " does not match digestAlgorithm " + jcaHash);
    }
    return new PSSParameterSpec(hashAlg, "MGF1", mgf1For(mgfHash), saltLen, trailerField);
  }

  private static void verifyCertTrust(
      X509Certificate signer,
      List<X509Certificate> embedded,
      Instant verifyTime,
      VerifyOptions opts) {
    Date when = Date.from(verifyTime);
    for (X509Certificate pinned : opts.pinnedCerts()) {
      if (Arrays.equals(encodedCert(signer), encodedCert(pinned))) {
        try {
          signer.checkValidity(when);
          return;
        } catch (CertificateExpiredException | CertificateNotYetValidException e) {
          throw new FileSignException(
              FileSignException.REASON_CERT_EXPIRED, "pinned signer certificate expired", e);
        }
      }
    }
    if (opts.roots().isEmpty()) {
      throw new FileSignException(
          FileSignException.REASON_UNTRUSTED_SIGNER,
          "signer does not match any pinned certificate");
    }
    try {
      Set<TrustAnchor> anchors = new HashSet<>();
      for (X509Certificate root : opts.roots()) {
        anchors.add(new TrustAnchor(root, null));
      }
      List<X509Certificate> chain = buildChain(signer, embedded, opts.roots());
      CertificateFactory cf = CertificateFactory.getInstance("X.509");
      CertPath path = cf.generateCertPath(chain);
      PKIXParameters params = new PKIXParameters(anchors);
      params.setRevocationEnabled(false);
      params.setDate(when);
      CertPathValidator.getInstance("PKIX").validate(path, params);
    } catch (GeneralSecurityException e) {
      String msg = e.getMessage() == null ? "" : e.getMessage().toLowerCase(Locale.ROOT);
      if (msg.contains("expired") || msg.contains("not yet valid") || msg.contains("validity")) {
        throw new FileSignException(
            FileSignException.REASON_CERT_EXPIRED, "signer certificate expired", e);
      }
      throw new FileSignException(
          FileSignException.REASON_UNTRUSTED_SIGNER, "certificate chain validation failed", e);
    }
    boolean[] keyUsage = signer.getKeyUsage();
    if (keyUsage != null) {
      boolean canSign = (keyUsage.length > 0 && keyUsage[0]) || (keyUsage.length > 1 && keyUsage[1]);
      if (!canSign) {
        throw new FileSignException(
            FileSignException.REASON_UNTRUSTED_SIGNER,
            "signer certificate KeyUsage does not allow digitalSignature or nonRepudiation");
      }
    }
  }

  private static List<X509Certificate> buildChain(
      X509Certificate leaf, List<X509Certificate> embedded, List<X509Certificate> roots) {
    List<X509Certificate> chain = new ArrayList<>();
    Set<X509Certificate> visited = new HashSet<>();
    chain.add(leaf);
    visited.add(leaf);
    X509Certificate cur = leaf;
    for (int depth = 0; depth < 8; depth++) {
      if (cur.getIssuerX500Principal().equals(cur.getSubjectX500Principal())) {
        break;
      }
      boolean issuerIsRoot = false;
      for (X509Certificate r : roots) {
        if (r.getSubjectX500Principal().equals(cur.getIssuerX500Principal())) {
          issuerIsRoot = true;
          break;
        }
      }
      if (issuerIsRoot) {
        break;
      }
      X509Certificate next = null;
      for (X509Certificate c : embedded) {
        if (!visited.contains(c)
            && c.getSubjectX500Principal().equals(cur.getIssuerX500Principal())) {
          next = c;
          break;
        }
      }
      if (next == null) {
        break;
      }
      visited.add(next);
      chain.add(next);
      cur = next;
    }
    return chain;
  }

  private static X509Certificate matchSignerCert(
      DerNode sidNode, List<X509Certificate> candidates) {
    if (sidNode.tag == 0x80) {
      byte[] ski = sidNode.content();
      if (ski.length == 0) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "empty SubjectKeyIdentifier");
      }
      for (X509Certificate c : candidates) {
        byte[] certSki = extractSubjectKeyId(c);
        if (certSki != null && Arrays.equals(certSki, ski)) {
          return c;
        }
      }
      throw new FileSignException(
          FileSignException.REASON_SIGNER_NOT_FOUND, "no certificate matches SKI");
    }
    if (sidNode.tag != 0x30) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "invalid SignerIdentifier");
    }
    List<DerNode> sidKids = sidNode.children();
    if (sidKids.size() != 2) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "invalid IssuerAndSerialNumber");
    }
    DerNode issuerNode = sidKids.get(0);
    DerNode serialNode = sidKids.get(1);
    if (issuerNode.tag != 0x30 || serialNode.tag != 0x02) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "malformed IssuerAndSerialNumber fields");
    }
    byte[] serialBytes = serialNode.content();
    if (serialBytes.length == 0) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "empty serialNumber in IssuerAndSerialNumber");
    }
    byte[] issuerDer = issuerNode.fullBytes();
    BigInteger serial = new BigInteger(serialBytes);
    for (X509Certificate c : candidates) {
      if (c.getSerialNumber().equals(serial)
          && Arrays.equals(c.getIssuerX500Principal().getEncoded(), issuerDer)) {
        return c;
      }
    }
    throw new FileSignException(
        FileSignException.REASON_SIGNER_NOT_FOUND, "no certificate matches IssuerAndSerialNumber");
  }

  private static byte @Nullable [] extractSubjectKeyId(X509Certificate cert) {
    byte[] ext = cert.getExtensionValue("2.5.29.14");
    if (ext == null) {
      return null;
    }
    try {
      DerNode outer = parseDer(ext);
      if (outer.tag != 0x04) {
        return null;
      }
      DerNode inner = parseDer(outer.content());
      if (inner.tag != 0x04) {
        return null;
      }
      byte[] certSki = inner.content();
      return certSki.length > 0 ? certSki : null;
    } catch (FileSignException ignored) {
      return null;
    }
  }

  private static List<X509Certificate> parseEmbeddedCerts(DerNode bag) {
    List<X509Certificate> out = new ArrayList<>();
    try {
      CertificateFactory cf = CertificateFactory.getInstance("X.509");
      for (DerNode elem : bag.children()) {
        if (elem.tag == 0x30) {
          out.add((X509Certificate) cf.generateCertificate(new ByteArrayInputStream(elem.fullBytes())));
        }
      }
    } catch (GeneralSecurityException e) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "parse embedded cert", e);
    }
    return out;
  }

  private static byte[] extractOctetStringBytes(DerNode node) {
    if (node.tag == 0x04) {
      return node.content();
    }
    if (node.tag == 0x24) {
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      for (DerNode child : node.children()) {
        out.writeBytes(extractOctetStringBytes(child));
      }
      return out.toByteArray();
    }
    throw new FileSignException(
        FileSignException.REASON_MALFORMED, "eContent is not OCTET STRING");
  }

  private static byte[] decodeEnvelopeBytes(byte[] in) {
    // Raw DER / BER SEQUENCE: checked before trimming, as Go's decodeEnvelopeBytes does, because
    // binary DER (a trailing signature byte) can legitimately end in a byte that is ASCII
    // whitespace (0x09, 0x0a, 0x0d, 0x20).
    if (in.length > 0 && in[0] == 0x30) {
      return in;
    }
    int start = 0;
    int end = in.length;
    while (start < end && isAsciiSpace(in[start])) {
      start++;
    }
    while (end > start && isAsciiSpace(in[end - 1])) {
      end--;
    }
    if (start >= end) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty CMS input");
    }
    byte[] trimmed = Arrays.copyOfRange(in, start, end);
    if (trimmed[0] == 0x30) {
      return trimmed;
    }
    String text = new String(trimmed, StandardCharsets.US_ASCII);
    if (text.startsWith("-----BEGIN ")) {
      int nl = text.indexOf('\n');
      int endIdx = text.indexOf("-----END ");
      if (nl < 0 || endIdx < 0 || endIdx <= nl) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "malformed PEM block");
      }
      String b64 = text.substring(nl + 1, endIdx).replaceAll("\\s+", "");
      try {
        return Base64.getDecoder().decode(b64);
      } catch (IllegalArgumentException e) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "invalid PEM base64", e);
      }
    }
    String compact = text.replaceAll("\\s+", "");
    try {
      byte[] decoded = Base64.getDecoder().decode(compact);
      if (decoded.length == 0 || decoded[0] != 0x30) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "CMS input is not DER, PEM, or Base64 DER");
      }
      return decoded;
    } catch (IllegalArgumentException e) {
      throw new FileSignException(
          FileSignException.REASON_MALFORMED, "CMS input is not DER, PEM, or Base64 DER", e);
    }
  }

  private static boolean isAsciiSpace(byte b) {
    return b == ' ' || b == '\t' || b == '\r' || b == '\n';
  }

  // ---- Minimal BER-to-DER normalizer & DER TLV reader -----------------------------------------

  private static byte[] normalizeBerToDer(byte[] in) {
    BerResult r = normalizeBerElem(in, 0, in.length, 0);
    if (r.nextOffset != in.length) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "trailing ASN.1 bytes");
    }
    return r.rewritten != null ? r.rewritten : in;
  }

  private record BerResult(int nextOffset, byte @Nullable [] rewritten) {}

  private static boolean isMinimalDerLength(int nBytes, int len) {
    return switch (nBytes) {
      case 1 -> len >= 128;
      case 2 -> len >= (1 << 8);
      case 3 -> len >= (1 << 16);
      case 4 -> len >= (1 << 24);
      default -> false;
    };
  }

  private static BerResult normalizeBerElem(byte[] in, int off, int limit, int depth) {
    if (depth > MAX_ASN1_DEPTH) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "ASN.1 nesting too deep");
    }
    if (limit - off < 2) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "truncated ASN.1");
    }
    int tagStart = off;
    int first = in[off++] & 0xff;
    boolean constructed = (first & 0x20) != 0;
    if ((first & 0x1f) == 0x1f) {
      int count = 0;
      while (true) {
        if (off >= limit || ++count > 5) {
          throw new FileSignException(FileSignException.REASON_MALFORMED, "malformed high tag");
        }
        if ((in[off++] & 0x80) == 0) {
          break;
        }
      }
    }
    int tagEnd = off;
    if (off >= limit) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "truncated ASN.1 length");
    }
    int lenByte = in[off++] & 0xff;
    if (lenByte == 0x80) {
      if (!constructed) {
        throw new FileSignException(
            FileSignException.REASON_MALFORMED, "indefinite length on primitive");
      }
      ByteArrayOutputStream body = new ByteArrayOutputStream();
      while (true) {
        if (limit - off < 2) {
          throw new FileSignException(
              FileSignException.REASON_MALFORMED, "unterminated indefinite-length BER");
        }
        if (in[off] == 0x00 && in[off + 1] == 0x00) {
          off += 2;
          break;
        }
        int childStart = off;
        BerResult child = normalizeBerElem(in, off, limit, depth + 1);
        if (child.rewritten != null) {
          body.writeBytes(child.rewritten);
        } else {
          body.write(in, childStart, child.nextOffset - childStart);
        }
        off = child.nextOffset;
      }
      byte[] tagBytes = Arrays.copyOfRange(in, tagStart, tagEnd);
      return new BerResult(off, encodeTagLenBody(tagBytes, body.toByteArray()));
    }

    int len;
    boolean minimalLen;
    if ((lenByte & 0x80) == 0) {
      len = lenByte;
      minimalLen = true;
    } else {
      int nBytes = lenByte & 0x7f;
      if (nBytes == 0 || nBytes > 4 || nBytes > limit - off) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "invalid ASN.1 length");
      }
      len = 0;
      for (int i = 0; i < nBytes; i++) {
        len = (len << 8) | (in[off++] & 0xff);
      }
      minimalLen = isMinimalDerLength(nBytes, len);
    }
    if (len < 0 || len > limit - off) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "ASN.1 length out of bounds");
    }
    int contentEnd = off + len;
    if (!constructed) {
      if (minimalLen) {
        return new BerResult(contentEnd, null);
      }
      byte[] tagBytes = Arrays.copyOfRange(in, tagStart, tagEnd);
      byte[] body = Arrays.copyOfRange(in, off, contentEnd);
      return new BerResult(contentEnd, encodeTagLenBody(tagBytes, body));
    }
    ByteArrayOutputStream body = minimalLen ? null : new ByteArrayOutputStream();
    int cur = off;
    while (cur < contentEnd) {
      BerResult child = normalizeBerElem(in, cur, contentEnd, depth + 1);
      if (body == null && child.rewritten != null) {
        body = new ByteArrayOutputStream();
        body.write(in, off, cur - off);
      }
      if (body != null) {
        if (child.rewritten != null) {
          body.writeBytes(child.rewritten);
        } else {
          body.write(in, cur, child.nextOffset - cur);
        }
      }
      cur = child.nextOffset;
    }
    if (cur != contentEnd) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "child overflowed parent");
    }
    if (body == null) {
      return new BerResult(contentEnd, null);
    }
    byte[] tagBytes = Arrays.copyOfRange(in, tagStart, tagEnd);
    return new BerResult(contentEnd, encodeTagLenBody(tagBytes, body.toByteArray()));
  }

  private static byte[] encodeTagLenBody(byte[] tag, byte[] body) {
    int l = body.length;
    byte[] lenBytes;
    if (l < 128) {
      lenBytes = new byte[] {(byte) l};
    } else if (l < (1 << 8)) {
      lenBytes = new byte[] {(byte) 0x81, (byte) l};
    } else if (l < (1 << 16)) {
      lenBytes = new byte[] {(byte) 0x82, (byte) (l >> 8), (byte) l};
    } else if (l < (1 << 24)) {
      lenBytes = new byte[] {(byte) 0x83, (byte) (l >> 16), (byte) (l >> 8), (byte) l};
    } else {
      lenBytes =
          new byte[] {
            (byte) 0x84, (byte) (l >> 24), (byte) (l >> 16), (byte) (l >> 8), (byte) l
          };
    }
    byte[] out = new byte[tag.length + lenBytes.length + body.length];
    System.arraycopy(tag, 0, out, 0, tag.length);
    System.arraycopy(lenBytes, 0, out, tag.length, lenBytes.length);
    System.arraycopy(body, 0, out, tag.length + lenBytes.length, body.length);
    return out;
  }

  private static final class DerNode {
    final int tag;
    final byte[] buf;
    final int start;
    final int contentStart;
    final int end;

    DerNode(int tag, byte[] buf, int start, int contentStart, int end) {
      this.tag = tag;
      this.buf = buf;
      this.start = start;
      this.contentStart = contentStart;
      this.end = end;
    }

    byte[] content() {
      return Arrays.copyOfRange(buf, contentStart, end);
    }

    byte[] fullBytes() {
      return Arrays.copyOfRange(buf, start, end);
    }

    List<DerNode> children() {
      List<DerNode> out = new ArrayList<>();
      int pos = contentStart;
      while (pos < end) {
        DerNode child = parseDerAt(buf, pos, end);
        out.add(child);
        pos = child.end;
      }
      return out;
    }
  }

  private static DerNode parseDer(byte[] der) {
    DerNode n = parseDerAt(der, 0, der.length);
    if (n.end != der.length) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "trailing DER bytes");
    }
    return n;
  }

  private static DerNode parseDerAt(byte[] buf, int pos, int limit) {
    if (limit - pos < 2) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "truncated DER");
    }
    int start = pos;
    int tag = buf[pos++] & 0xff;
    if ((tag & 0x1f) == 0x1f) {
      int count = 0;
      while (true) {
        if (pos >= limit || ++count > 5) {
          throw new FileSignException(FileSignException.REASON_MALFORMED, "malformed high tag");
        }
        if ((buf[pos++] & 0x80) == 0) {
          break;
        }
      }
    }
    if (pos >= limit) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "truncated DER length");
    }
    int lb = buf[pos++] & 0xff;
    int len;
    if ((lb & 0x80) == 0) {
      len = lb;
    } else {
      int nBytes = lb & 0x7f;
      if (nBytes == 0 || nBytes > 4 || nBytes > limit - pos) {
        throw new FileSignException(FileSignException.REASON_MALFORMED, "bad DER length");
      }
      len = 0;
      for (int i = 0; i < nBytes; i++) {
        len = (len << 8) | (buf[pos++] & 0xff);
      }
    }
    if (len < 0 || len > limit - pos) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "DER element truncated");
    }
    return new DerNode(tag, buf, start, pos, pos + len);
  }

  private static String readAlgOid(DerNode algId) {
    if (algId.tag != 0x30 || algId.children().isEmpty()) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "malformed AlgorithmIdentifier");
    }
    return readOid(algId.children().get(0));
  }

  private static String readOid(DerNode node) {
    if (node.tag != 0x06) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "expected OBJECT IDENTIFIER");
    }
    byte[] b = node.content();
    if (b.length == 0) {
      throw new FileSignException(FileSignException.REASON_MALFORMED, "empty OID");
    }
    StringBuilder sb = new StringBuilder();
    int first = b[0] & 0xff;
    sb.append(Math.min(2, first / 40)).append('.').append(first < 80 ? first % 40 : first - 80);
    long val = 0;
    for (int i = 1; i < b.length; i++) {
      int x = b[i] & 0xff;
      val = (val << 7) | (x & 0x7f);
      if ((x & 0x80) == 0) {
        sb.append('.').append(val);
        val = 0;
      }
    }
    return sb.toString();
  }

  private static @Nullable Instant parseAsn1Time(DerNode node) {
    String s = new String(node.content(), StandardCharsets.US_ASCII);
    try {
      if (node.tag == 0x17 && s.endsWith("Z") && s.length() == 13) {
        int yy = Integer.parseInt(s.substring(0, 2));
        int year = yy >= 50 ? 1900 + yy : 2000 + yy;
        String iso =
            year
                + "-"
                + s.substring(2, 4)
                + "-"
                + s.substring(4, 6)
                + "T"
                + s.substring(6, 8)
                + ":"
                + s.substring(8, 10)
                + ":"
                + s.substring(10, 12)
                + "Z";
        return Instant.parse(iso);
      }
      if (node.tag == 0x18 && s.endsWith("Z") && s.length() >= 15) {
        DateTimeFormatter fmt = DateTimeFormatter.ofPattern("yyyyMMddHHmmss'Z'").withZone(ZoneOffset.UTC);
        return fmt.parse(s.substring(0, 14) + "Z", Instant::from);
      }
    } catch (RuntimeException ignored) {
      return null;
    }
    return null;
  }

  private static String jcaHashFromOid(String oid, boolean allowSha1) {
    return switch (oid) {
      case OID_SHA256 -> "SHA-256";
      case OID_SHA384 -> "SHA-384";
      case OID_SHA512 -> "SHA-512";
      case OID_SHA1 -> {
        if (!allowSha1) {
          throw new FileSignException(
              FileSignException.REASON_UNSUPPORTED_ALG,
              "SHA-1 refused by default (set allowLegacySha1 for legacy SAP ECC)");
        }
        yield "SHA-1";
      }
      default ->
          throw new FileSignException(
              FileSignException.REASON_UNSUPPORTED_ALG, "unsupported digest OID: " + oid);
    };
  }

  private static void checkRsaSigOid(String oid, String jcaHash, boolean allowSha1) {
    boolean ok =
        OID_RSA_ENCRYPTION.equals(oid)
            || (OID_SHA256_WITH_RSA.equals(oid) && "SHA-256".equals(jcaHash))
            || (OID_SHA384_WITH_RSA.equals(oid) && "SHA-384".equals(jcaHash))
            || (OID_SHA512_WITH_RSA.equals(oid) && "SHA-512".equals(jcaHash))
            || (OID_SHA1_WITH_RSA.equals(oid) && "SHA-1".equals(jcaHash) && allowSha1);
    if (!ok) {
      throw new FileSignException(
          FileSignException.REASON_UNSUPPORTED_ALG, "unsupported RSA signature OID: " + oid);
    }
  }

  private static void checkEcdsaSigOid(String oid, String jcaHash, boolean allowSha1) {
    boolean ok =
        OID_EC_PUBLIC_KEY.equals(oid)
            || (OID_ECDSA_SHA256.equals(oid) && "SHA-256".equals(jcaHash))
            || (OID_ECDSA_SHA384.equals(oid) && "SHA-384".equals(jcaHash))
            || (OID_ECDSA_SHA512.equals(oid) && "SHA-512".equals(jcaHash))
            || (OID_ECDSA_SHA1.equals(oid) && "SHA-1".equals(jcaHash) && allowSha1);
    if (!ok) {
      throw new FileSignException(
          FileSignException.REASON_UNSUPPORTED_ALG, "unsupported ECDSA signature OID: " + oid);
    }
  }

  private static String rsaSigAlgName(String jcaHash) {
    return switch (jcaHash) {
      case "SHA-256" -> "SHA256withRSA";
      case "SHA-384" -> "SHA384withRSA";
      case "SHA-512" -> "SHA512withRSA";
      case "SHA-1" -> "SHA1withRSA";
      default -> throw new IllegalArgumentException(jcaHash);
    };
  }

  private static String ecdsaSigAlgName(String jcaHash) {
    return switch (jcaHash) {
      case "SHA-256" -> "SHA256withECDSA";
      case "SHA-384" -> "SHA384withECDSA";
      case "SHA-512" -> "SHA512withECDSA";
      case "SHA-1" -> "SHA1withECDSA";
      default -> throw new IllegalArgumentException(jcaHash);
    };
  }

  private static MGF1ParameterSpec mgf1For(String jcaHash) {
    return switch (jcaHash) {
      case "SHA-256" -> MGF1ParameterSpec.SHA256;
      case "SHA-384" -> MGF1ParameterSpec.SHA384;
      case "SHA-512" -> MGF1ParameterSpec.SHA512;
      default -> MGF1ParameterSpec.SHA1;
    };
  }

  private static MessageDigest newMessageDigest(String alg) {
    try {
      return MessageDigest.getInstance(alg);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private static byte[] encodedCert(X509Certificate c) {
    try {
      return c.getEncoded();
    } catch (GeneralSecurityException e) {
      return new byte[0];
    }
  }
}
