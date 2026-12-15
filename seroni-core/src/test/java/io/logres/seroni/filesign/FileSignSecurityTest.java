package io.logres.seroni.filesign;

import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import io.logres.seroni.filesign.FileSignKeys.KeySet;
import io.logres.seroni.filesign.FileSignKeys.SigningKey;
import io.logres.seroni.filesign.FileSigner.FileDigest;
import io.logres.seroni.filesign.FileSigner.SignOptions;
import io.logres.seroni.filesign.FileSigner.VerifiedManifest;
import io.logres.seroni.filesign.FileSigner.VerifyOptions;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.Principal;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.Signature;
import java.security.cert.CertificateEncodingException;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.ECFieldFp;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.EllipticCurve;
import java.security.spec.MGF1ParameterSpec;
import java.security.spec.PSSParameterSpec;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import javax.security.auth.x500.X500Principal;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

class FileSignSecurityTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final byte[] PAYLOAD = "hello flowcatalyst filesign\n".getBytes(StandardCharsets.UTF_8);
  private static final Instant NOW = Instant.parse("2026-12-09T12:00:00Z");
  private static final Instant NOT_BEFORE = Instant.parse("2026-01-01T00:00:00Z");
  private static final Instant NOT_AFTER = Instant.parse("2028-01-01T00:00:00Z");

  // ---- H-4: SKI matching & IssuerAndSerialNumber validation ------------------------------------

  @Test
  void skiExactMatchSucceedsAndSuffixMismatchFails() throws Exception {
    KeyPair kp = generateRsa2048();
    byte[] ski = new byte[20];
    for (int i = 0; i < ski.length; i++) {
      ski[i] = (byte) (0x10 + i);
    }
    X509Certificate cert =
        buildCert(kp.getPublic(), "CN=SKI-Test", BigInteger.valueOf(42), "CN=SKI-Test", kp.getPrivate(),
            "SHA256withRSA", ski, null, false);

    CmsVerifier.VerifyOptions opts =
        new CmsVerifier.VerifyOptions(List.of(cert), List.of(), List.of(), NOW, false, false, 0);

    // Exact SKI match succeeds
    byte[] validCms = buildDetachedCms(cert, kp.getPrivate(), PAYLOAD, true, ski, true, null, null, List.of());
    CmsVerifier.Verified verified =
        CmsVerifier.verifyDetached(validCms, new ByteArrayInputStream(PAYLOAD), opts);
    assertEquals("RSA-PKCS1v15", verified.signatureAlg());

    // 1-byte suffix mismatch MUST be rejected (previous endsWith bug accepted this)
    byte[] oneByteSuffix = new byte[] {ski[ski.length - 1]};
    byte[] suffixCms =
        buildDetachedCms(cert, kp.getPrivate(), PAYLOAD, true, oneByteSuffix, true, null, null, List.of());
    FileSignException ex =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(suffixCms, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_SIGNER_NOT_FOUND, ex.reason());

    // 19-byte suffix mismatch MUST also be rejected
    byte[] nineteenByteSuffix = java.util.Arrays.copyOfRange(ski, 1, ski.length);
    byte[] suffix19Cms =
        buildDetachedCms(cert, kp.getPrivate(), PAYLOAD, true, nineteenByteSuffix, true, null, null, List.of());
    FileSignException ex2 =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(suffix19Cms, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_SIGNER_NOT_FOUND, ex2.reason());
  }

  @Test
  void malformedIssuerAndSerialNumberThrowsFileSignException() throws Exception {
    KeyPair kp = generateRsa2048();
    X509Certificate cert =
        buildCert(kp.getPublic(), "CN=IAS-Test", BigInteger.valueOf(7), "CN=IAS-Test", kp.getPrivate(),
            "SHA256withRSA", null, null, false);
    CmsVerifier.VerifyOptions opts =
        new CmsVerifier.VerifyOptions(List.of(cert), List.of(), List.of(), NOW, false, false, 0);

    // Empty INTEGER bytes in serialNumber (previously threw NumberFormatException)
    byte[] badSidEmptySerial = derSeq(cert.getIssuerX500Principal().getEncoded(), derTlv(0x02, new byte[0]));
    byte[] cmsEmptySerial = buildDetachedCmsWithRawSid(cert, badSidEmptySerial);
    FileSignException ex1 =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(cmsEmptySerial, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_MALFORMED, ex1.reason());

    // Wrong tag for serialNumber (OCTET STRING instead of INTEGER)
    byte[] badSidWrongTag = derSeq(cert.getIssuerX500Principal().getEncoded(), derOctetString(new byte[] {7}));
    byte[] cmsWrongTag = buildDetachedCmsWithRawSid(cert, badSidWrongTag);
    FileSignException ex2 =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(cmsWrongTag, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_MALFORMED, ex2.reason());
  }

  // ---- H-4: ASN.1 32-bit signed integer overflow -----------------------------------------------

  @Test
  void craftedAsn1Length0x7fffffffThrowsCleanFileSignException() throws Exception {
    KeyPair kp = generateRsa2048();
    X509Certificate cert =
        buildCert(kp.getPublic(), "CN=Overflow", BigInteger.ONE, "CN=Overflow", kp.getPrivate(),
            "SHA256withRSA", null, null, false);
    CmsVerifier.VerifyOptions opts =
        new CmsVerifier.VerifyOptions(List.of(cert), List.of(), List.of(), NOW, false, false, 0);

    // Top-level SEQUENCE declaring length 0x7fffffff (off + len overflows int to negative)
    byte[] topLevelOverflow = new byte[] {0x30, (byte) 0x84, 0x7f, (byte) 0xff, (byte) 0xff, (byte) 0xff, 0x05, 0x00};
    FileSignException ex1 =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(topLevelOverflow, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_MALFORMED, ex1.reason());

    // Nested OCTET STRING declaring length 0x7fffffff inside a valid outer SEQUENCE
    byte[] nestedOverflow =
        derSeq(new byte[] {0x04, (byte) 0x84, 0x7f, (byte) 0xff, (byte) 0xff, (byte) 0xff, 0x00});
    FileSignException ex2 =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(nestedOverflow, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_MALFORMED, ex2.reason());

    // Negative 32-bit length 0x80000000
    byte[] negativeLen = new byte[] {0x30, (byte) 0x84, (byte) 0x80, 0x00, 0x00, 0x00, 0x05, 0x00};
    FileSignException ex3 =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(negativeLen, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_MALFORMED, ex3.reason());
  }

  // ---- H-4: RSASSA-PSS-params parsing & validation ---------------------------------------------

  @Test
  void rsaPssParamsHonorsExplicitSaltLengthAndRejectsInvalidParams() throws Exception {
    KeyPair kp = generateRsa2048();
    X509Certificate cert =
        buildCert(kp.getPublic(), "CN=PSS", BigInteger.valueOf(99), "CN=PSS", kp.getPrivate(),
            "SHA256withRSA", null, null, false);
    CmsVerifier.VerifyOptions opts =
        new CmsVerifier.VerifyOptions(List.of(cert), List.of(), List.of(), NOW, false, false, 0);

    // Explicit saltLength = 20 with SHA-256 (distinct from digestLen = 32)
    PSSParameterSpec spec20 =
        new PSSParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA256, 20, 1);
    byte[] pssAlg20 = buildRsaPssAlgId("2.16.840.1.101.3.4.2.1", "2.16.840.1.101.3.4.2.1", 20, 1);
    byte[] cmsPss20 =
        buildDetachedCms(cert, kp.getPrivate(), PAYLOAD, false, null, true, pssAlg20, spec20, List.of());
    CmsVerifier.Verified v =
        CmsVerifier.verifyDetached(cmsPss20, new ByteArrayInputStream(PAYLOAD), opts);
    assertEquals("RSASSA-PSS", v.signatureAlg());

    // Mismatched hashAlgorithm in RSASSA-PSS-params (SHA-384 vs SignerInfo SHA-256)
    byte[] pssBadHash = buildRsaPssAlgId("2.16.840.1.101.3.4.2.2", "2.16.840.1.101.3.4.2.1", 32, 1);
    byte[] cmsBadHash =
        buildDetachedCms(cert, kp.getPrivate(), PAYLOAD, false, null, true, pssBadHash, spec20, List.of());
    FileSignException exHash =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(cmsBadHash, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_UNSUPPORTED_ALG, exHash.reason());

    // Mismatched MGF1 hash in RSASSA-PSS-params (SHA-384 vs SHA-256)
    byte[] pssBadMgf = buildRsaPssAlgId("2.16.840.1.101.3.4.2.1", "2.16.840.1.101.3.4.2.2", 32, 1);
    byte[] cmsBadMgf =
        buildDetachedCms(cert, kp.getPrivate(), PAYLOAD, false, null, true, pssBadMgf, spec20, List.of());
    FileSignException exMgf =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(cmsBadMgf, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_UNSUPPORTED_ALG, exMgf.reason());

    // Negative saltLength
    byte[] pssNegSalt = buildRsaPssAlgId("2.16.840.1.101.3.4.2.1", "2.16.840.1.101.3.4.2.1", -1, 1);
    byte[] cmsNegSalt =
        buildDetachedCms(cert, kp.getPrivate(), PAYLOAD, false, null, true, pssNegSalt, spec20, List.of());
    FileSignException exSalt =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(cmsNegSalt, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_MALFORMED, exSalt.reason());

    // Invalid trailerField != 1
    byte[] pssBadTrailer = buildRsaPssAlgId("2.16.840.1.101.3.4.2.1", "2.16.840.1.101.3.4.2.1", 32, 2);
    byte[] cmsBadTrailer =
        buildDetachedCms(cert, kp.getPrivate(), PAYLOAD, false, null, true, pssBadTrailer, spec20, List.of());
    FileSignException exTrailer =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(cmsBadTrailer, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_UNSUPPORTED_ALG, exTrailer.reason());
  }

  // ---- H-4: CMS without signedAttrs ------------------------------------------------------------

  @Test
  void cmsWithoutSignedAttrsVerifiesRsaEcdsaAndRsaPss() throws Exception {
    KeyPair rsaKp = generateRsa2048();
    X509Certificate rsaCert =
        buildCert(rsaKp.getPublic(), "CN=NoAttrs-RSA", BigInteger.valueOf(101), "CN=NoAttrs-RSA",
            rsaKp.getPrivate(), "SHA256withRSA", null, null, false);
    CmsVerifier.VerifyOptions rsaOpts =
        new CmsVerifier.VerifyOptions(List.of(rsaCert), List.of(), List.of(), NOW, false, false, 0);

    // RSA-PKCS1v15 detached without signedAttrs
    byte[] rsaNoAttrs =
        buildDetachedCms(rsaCert, rsaKp.getPrivate(), PAYLOAD, false, null, false, null, null, List.of());
    CmsVerifier.Verified v1 =
        CmsVerifier.verifyDetached(rsaNoAttrs, new ByteArrayInputStream(PAYLOAD), rsaOpts);
    assertEquals("RSA-PKCS1v15", v1.signatureAlg());

    // Tampered payload fails
    byte[] tampered = "tampered".getBytes(StandardCharsets.UTF_8);
    FileSignException exTampered =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(rsaNoAttrs, new ByteArrayInputStream(tampered), rsaOpts));
    assertEquals(FileSignException.REASON_INVALID_SIGNATURE, exTampered.reason());

    // RSA-PSS detached without signedAttrs
    PSSParameterSpec pssSpec =
        new PSSParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA256, 32, 1);
    byte[] pssAlg = buildRsaPssAlgId("2.16.840.1.101.3.4.2.1", "2.16.840.1.101.3.4.2.1", 32, 1);
    byte[] pssNoAttrs =
        buildDetachedCms(rsaCert, rsaKp.getPrivate(), PAYLOAD, false, null, false, pssAlg, pssSpec, List.of());
    CmsVerifier.Verified vPss =
        CmsVerifier.verifyDetached(pssNoAttrs, new ByteArrayInputStream(PAYLOAD), rsaOpts);
    assertEquals("RSASSA-PSS", vPss.signatureAlg());

    // ECDSA P-256 detached without signedAttrs
    KeyPair ecKp = generateEcP256();
    X509Certificate ecCert =
        buildCert(ecKp.getPublic(), "CN=NoAttrs-EC", BigInteger.valueOf(102), "CN=NoAttrs-EC",
            ecKp.getPrivate(), "SHA256withECDSA", null, null, false);
    CmsVerifier.VerifyOptions ecOpts =
        new CmsVerifier.VerifyOptions(List.of(ecCert), List.of(), List.of(), NOW, false, false, 0);
    byte[] ecNoAttrs =
        buildDetachedCms(ecCert, ecKp.getPrivate(), PAYLOAD, false, null, false, null, null, List.of());
    CmsVerifier.Verified vEc =
        CmsVerifier.verifyDetached(ecNoAttrs, new ByteArrayInputStream(PAYLOAD), ecOpts);
    assertEquals("ECDSA", vEc.signatureAlg());
  }

  // ---- H-4: Cycle guard in buildChain & KeyUsage on CA-verified certs --------------------------

  @Test
  void certChainCycleTerminatesWithUntrustedSigner() throws Exception {
    KeyPair kpA = generateRsa2048();
    KeyPair kpB = generateRsa2048();
    KeyPair kpRoot = generateRsa2048();

    // Cross-signed cycle: A issued by B, B issued by A
    X509Certificate certA =
        buildCert(kpA.getPublic(), "CN=Cycle-A", BigInteger.valueOf(1), "CN=Cycle-B",
            kpB.getPrivate(), "SHA256withRSA", null, new boolean[] {true, false, false}, false);
    X509Certificate certB =
        buildCert(kpB.getPublic(), "CN=Cycle-B", BigInteger.valueOf(2), "CN=Cycle-A",
            kpA.getPrivate(), "SHA256withRSA", null, new boolean[] {false, false, false, false, false, true}, true);
    X509Certificate root =
        buildCert(kpRoot.getPublic(), "CN=Unrelated-Root", BigInteger.valueOf(3), "CN=Unrelated-Root",
            kpRoot.getPrivate(), "SHA256withRSA", null, new boolean[] {false, false, false, false, false, true}, true);

    byte[] cms =
        buildDetachedCms(certA, kpA.getPrivate(), PAYLOAD, false, null, true, null, null, List.of(certB));
    CmsVerifier.VerifyOptions opts =
        new CmsVerifier.VerifyOptions(List.of(), List.of(root), List.of(), NOW, false, false, 0);
    FileSignException ex =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(cms, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_UNTRUSTED_SIGNER, ex.reason());
  }

  @Test
  void caVerifiedCertKeyUsageEnforced() throws Exception {
    KeyPair caKp = generateRsa2048();
    KeyPair leafKp = generateRsa2048();
    X509Certificate caCert =
        buildCert(caKp.getPublic(), "CN=Partner-CA", BigInteger.valueOf(1), "CN=Partner-CA",
            caKp.getPrivate(), "SHA256withRSA", null, new boolean[] {false, false, false, false, false, true}, true);
    CmsVerifier.VerifyOptions opts =
        new CmsVerifier.VerifyOptions(List.of(), List.of(caCert), List.of(), NOW, false, false, 0);

    // Leaf with keyEncipherment only (no digitalSignature / nonRepudiation) -> rejected
    X509Certificate encOnlyLeaf =
        buildCert(leafKp.getPublic(), "CN=Enc-Only", BigInteger.valueOf(2), "CN=Partner-CA",
            caKp.getPrivate(), "SHA256withRSA", null, new boolean[] {false, false, true}, false);
    byte[] cmsEncOnly =
        buildDetachedCms(encOnlyLeaf, leafKp.getPrivate(), PAYLOAD, false, null, true, null, null, List.of());
    FileSignException ex =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(cmsEncOnly, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_UNTRUSTED_SIGNER, ex.reason());

    // Leaf with nonRepudiation -> accepted
    X509Certificate nonRepLeaf =
        buildCert(leafKp.getPublic(), "CN=NonRep", BigInteger.valueOf(3), "CN=Partner-CA",
            caKp.getPrivate(), "SHA256withRSA", null, new boolean[] {false, true}, false);
    byte[] cmsNonRep =
        buildDetachedCms(nonRepLeaf, leafKp.getPrivate(), PAYLOAD, false, null, true, null, null, List.of());
    CmsVerifier.Verified verified =
        CmsVerifier.verifyDetached(cmsNonRep, new ByteArrayInputStream(PAYLOAD), opts);
    assertEquals("RSA-PKCS1v15", verified.signatureAlg());
  }

  @Test
  void weakEcdsaCurveUnder256BitsRejected() throws Exception {
    KeyPair ecKp = generateEcP256();
    X509Certificate realCert =
        buildCert(ecKp.getPublic(), "CN=Weak-EC", BigInteger.valueOf(55), "CN=Weak-EC",
            ecKp.getPrivate(), "SHA256withECDSA", null, null, false);
    byte[] cms =
        buildDetachedCms(realCert, ecKp.getPrivate(), PAYLOAD, false, null, true, null, null, List.of());

    // Wrap the pinned cert with a 192-bit EC public key to exercise the < 256-bit guard
    BigInteger p192 = BigInteger.ONE.shiftLeft(192).subtract(BigInteger.ONE.shiftLeft(64)).subtract(BigInteger.ONE);
    ECParameterSpec weakSpec =
        new ECParameterSpec(
            new EllipticCurve(new ECFieldFp(p192), BigInteger.ONE, BigInteger.ONE),
            new ECPoint(BigInteger.ONE, BigInteger.TWO),
            BigInteger.TEN,
            1);
    ECPublicKey weakKey =
        new ECPublicKey() {
          @Override
          public ECPoint getW() {
            return new ECPoint(BigInteger.ONE, BigInteger.TWO);
          }

          @Override
          public String getAlgorithm() {
            return "EC";
          }

          @Override
          public String getFormat() {
            return "X.509";
          }

          @Override
          public byte[] getEncoded() {
            return new byte[0];
          }

          @Override
          public ECParameterSpec getParams() {
            return weakSpec;
          }
        };
    X509Certificate weakCert = new DelegateCertWithPublicKey(realCert, weakKey);
    // Strip embedded cert so the pinned weakCert is matched
    byte[] cmsNoEmbeddedCert =
        buildDetachedCms(realCert, ecKp.getPrivate(), PAYLOAD, false, null, true, null, null, null);
    CmsVerifier.VerifyOptions opts =
        new CmsVerifier.VerifyOptions(List.of(weakCert), List.of(), List.of(), NOW, false, false, 0);
    FileSignException ex =
        assertThrows(
            FileSignException.class,
            () -> CmsVerifier.verifyDetached(cmsNoEmbeddedCert, new ByteArrayInputStream(PAYLOAD), opts));
    assertEquals(FileSignException.REASON_UNSUPPORTED_ALG, ex.reason());

    // Sanity check: the real P-256 cert verifies normally
    CmsVerifier.VerifyOptions okOpts =
        new CmsVerifier.VerifyOptions(List.of(realCert), List.of(), List.of(), NOW, false, false, 0);
    CmsVerifier.verifyDetached(cms, new ByteArrayInputStream(PAYLOAD), okOpts);
  }

  // ---- H-6 / L-2 / L-3: FileSigner & FileSignKeys fixes ----------------------------------------

  @Test
  void duplicateKidInEnvelopeSignaturesRejected() throws Exception {
    SigningKey ed = FileSignKeys.generateEd25519("dup-kid-1");
    KeySet ks = KeySet.fromSigners(ed);
    FileDigest fd = FileSigner.digestStream("file.txt", "text/plain", new ByteArrayInputStream(PAYLOAD));
    byte[] envBytes =
        FileSigner.signDigests(
            List.of(ed), List.of(fd), new SignOptions("https://iss.test", NOW, null, null, Map.of()));

    // Duplicate the signature entry with the same kid
    ObjectNode env = (ObjectNode) JSON.readTree(envBytes);
    ArrayNode sigs = (ArrayNode) env.get("signatures");
    sigs.add(sigs.get(0).deepCopy());

    FileSignException ex =
        assertThrows(
            FileSignException.class,
            () -> FileSigner.verifyEnvelope(ks, JSON.writeValueAsBytes(env), VerifyOptions.classical()));
    assertEquals(FileSignException.REASON_MALFORMED, ex.reason());
  }

  @Test
  void moreThanMaxSignaturesRejected() throws Exception {
    List<SigningKey> sixteenKeys = new ArrayList<>();
    for (int i = 0; i < FileSigner.MAX_SIGNATURES; i++) {
      sixteenKeys.add(FileSignKeys.generateEd25519("k-" + i));
    }
    KeySet ks = KeySet.of(sixteenKeys.stream().map(SigningKey::toPublic).toList());
    FileDigest fd = FileSigner.digestStream("file.txt", "text/plain", new ByteArrayInputStream(PAYLOAD));

    // Exactly MAX_SIGNATURES (16) succeeds
    byte[] validEnv =
        FileSigner.signDigests(
            sixteenKeys, List.of(fd), new SignOptions("https://iss.test", NOW, null, null, Map.of()));
    VerifiedManifest vm = FileSigner.verifyEnvelope(ks, validEnv, VerifyOptions.classical());
    assertEquals(FileSigner.MAX_SIGNATURES, vm.signatures().size());

    // 17 signatures rejected
    ObjectNode overEnv = (ObjectNode) JSON.readTree(validEnv);
    ArrayNode sigs = (ArrayNode) overEnv.get("signatures");
    ObjectNode extraSig = (ObjectNode) sigs.get(0).deepCopy();
    extraSig.put("kid", "k-16");
    sigs.add(extraSig);

    FileSignException ex =
        assertThrows(
            FileSignException.class,
            () -> FileSigner.verifyEnvelope(ks, JSON.writeValueAsBytes(overEnv), VerifyOptions.classical()));
    assertEquals(FileSignException.REASON_MALFORMED, ex.reason());
  }

  @Test
  void invalidRsaPublicExponentRejected() throws Exception {
    SigningKey rsa = FileSignKeys.generateRsa("rsa-exp-test", 2048);
    RSAPublicKey pub = (RSAPublicKey) rsa.publicKey();
    String nB64 = Base64.getUrlEncoder().withoutPadding().encodeToString(unsignedBytes(pub.getModulus()));

    for (int badExp : new int[] {1, 2, 4}) {
      String eB64 =
          Base64.getUrlEncoder().withoutPadding().encodeToString(unsignedBytes(BigInteger.valueOf(badExp)));
      Map<String, Object> jwk = new LinkedHashMap<>();
      jwk.put("kty", "RSA");
      jwk.put("use", "sig");
      jwk.put("alg", "RS256");
      jwk.put("kid", "rsa-bad-" + badExp);
      jwk.put("n", nB64);
      jwk.put("e", eB64);
      byte[] jwksJson = JSON.writeValueAsBytes(Map.of("keys", List.of(jwk)));

      FileSignException ex =
          assertThrows(FileSignException.class, () -> KeySet.parseJwks(jwksJson), "e=" + badExp);
      assertEquals(FileSignException.REASON_MALFORMED, ex.reason());
    }
  }

  @Test
  void oversizedManifestHeaderRejectedBeforeBase64Decode() {
    int maxEncodedLen = (int) (((long) FileSigner.MAX_ENVELOPE_BYTES * 4 + 2) / 3);
    // Use invalid base64url chars ('!'): if decodeB64 ran before the length check, this would
    // throw REASON_MALFORMED instead of REASON_ENVELOPE_TOO_LARGE.
    String oversizedInvalidChars = "!".repeat(maxEncodedLen + 1);
    FileSignException ex1 =
        assertThrows(
            FileSignException.class, () -> FileSigner.parseManifestHeader(oversizedInvalidChars));
    assertEquals(FileSignException.REASON_ENVELOPE_TOO_LARGE, ex1.reason());

    String oversizedValidChars = "A".repeat(maxEncodedLen + 1);
    FileSignException ex2 =
        assertThrows(
            FileSignException.class, () -> FileSigner.parseManifestHeader(oversizedValidChars));
    assertEquals(FileSignException.REASON_ENVELOPE_TOO_LARGE, ex2.reason());

    // Valid small header round-trips cleanly
    byte[] small = "{\"ok\":true}".getBytes(StandardCharsets.UTF_8);
    String encoded = FileSigner.manifestHeader(small);
    assertArrayEquals(small, FileSigner.parseManifestHeader(encoded));
  }

  // ---- Binary DER whose last byte is ASCII whitespace -------------------------------------------

  @Test
  void derInputEndingInWhitespaceByteIsNotTrimmed() throws Exception {
    KeyPair kp = generateRsa2048();
    X509Certificate cert =
        buildCert(kp.getPublic(), "CN=Trailing", BigInteger.valueOf(7), "CN=Trailing", kp.getPrivate(),
            "SHA256withRSA", null, null, false);
    CmsVerifier.VerifyOptions opts =
        new CmsVerifier.VerifyOptions(List.of(cert), List.of(), List.of(), NOW, false, false, 0);

    // The CMS ends with the signature's last byte; vary the payload until that byte is whitespace.
    for (int i = 0; i < 5000; i++) {
      byte[] payload = ("payload " + i).getBytes(StandardCharsets.UTF_8);
      byte[] cms = buildDetachedCms(cert, kp.getPrivate(), payload, false, null, false, null, null, List.of());
      byte last = cms[cms.length - 1];
      if (last == ' ' || last == '\t' || last == '\r' || last == '\n') {
        CmsVerifier.Verified v =
            CmsVerifier.verifyDetached(cms, new ByteArrayInputStream(payload), opts);
        assertEquals(cert, v.signer());
        return;
      }
    }
    throw new AssertionError("no signature ending in a whitespace byte in 5000 payloads");
  }

  // ---- Minimal DER / X.509 / CMS test builders -------------------------------------------------

  private static KeyPair generateRsa2048() throws Exception {
    KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
    kpg.initialize(2048);
    return kpg.generateKeyPair();
  }

  private static KeyPair generateEcP256() throws Exception {
    KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
    kpg.initialize(new ECGenParameterSpec("secp256r1"));
    return kpg.generateKeyPair();
  }

  private static X509Certificate buildCert(
      PublicKey subjectPub,
      String subjectDn,
      BigInteger serial,
      String issuerDn,
      PrivateKey issuerKey,
      String sigAlg,
      byte[] ski,
      boolean[] keyUsage,
      boolean isCa)
      throws Exception {
    byte[] sigAlgId = sigAlgIdForName(sigAlg);
    List<byte[]> exts = new ArrayList<>();
    if (isCa) {
      exts.add(derSeq(derOid("2.5.29.19"), derTlv(0x01, new byte[] {(byte) 0xff}),
          derOctetString(derSeq(derTlv(0x01, new byte[] {(byte) 0xff})))));
    } else {
      exts.add(derSeq(derOid("2.5.29.19"), derTlv(0x01, new byte[] {(byte) 0xff}),
          derOctetString(derSeq())));
    }
    if (keyUsage != null) {
      int bits = 0;
      for (int i = 0; i < keyUsage.length; i++) {
        if (keyUsage[i]) {
          bits |= (1 << (7 - i));
        }
      }
      byte[] kuBitStr = derBitString(new byte[] {(byte) bits}, 0);
      exts.add(derSeq(derOid("2.5.29.15"), derTlv(0x01, new byte[] {(byte) 0xff}),
          derOctetString(kuBitStr)));
    }
    if (ski != null) {
      exts.add(derSeq(derOid("2.5.29.14"), derOctetString(derOctetString(ski))));
    }

    byte[] tbs =
        derSeq(
            derTlv(0xA0, derInt(BigInteger.TWO)), // v3
            derInt(serial),
            sigAlgId,
            new X500Principal(issuerDn).getEncoded(),
            derSeq(derUtcTime(NOT_BEFORE), derUtcTime(NOT_AFTER)),
            new X500Principal(subjectDn).getEncoded(),
            subjectPub.getEncoded(),
            derTlv(0xA3, derSeq(exts.toArray(byte[][]::new))));

    Signature sig = Signature.getInstance(sigAlg);
    sig.initSign(issuerKey);
    sig.update(tbs);
    byte[] certDer = derSeq(tbs, sigAlgId, derBitString(sig.sign(), 0));
    CertificateFactory cf = CertificateFactory.getInstance("X.509");
    return (X509Certificate) cf.generateCertificate(new ByteArrayInputStream(certDer));
  }

  private static byte[] buildDetachedCms(
      X509Certificate signerCert,
      PrivateKey signerKey,
      byte[] payload,
      boolean useSki,
      byte[] skiBytes,
      boolean includeSignedAttrs,
      byte[] explicitSigAlgDer,
      PSSParameterSpec pssSpec,
      List<X509Certificate> extraCerts)
      throws Exception {
    byte[] sha256AlgId = derSeq(derOid("2.16.840.1.101.3.4.2.1"), derTlv(0x05, new byte[0]));
    byte[] sid =
        useSki
            ? derTlv(0x80, skiBytes)
            : derSeq(signerCert.getIssuerX500Principal().getEncoded(), derInt(signerCert.getSerialNumber()));

    byte[] signedAttrsImplicit = null;
    byte[] dataToSign = payload;
    if (includeSignedAttrs) {
      byte[] md = MessageDigest.getInstance("SHA-256").digest(payload);
      byte[] ctAttr = derSeq(derOid("1.2.840.113549.1.9.3"), derSet(derOid("1.2.840.113549.1.7.1")));
      byte[] mdAttr = derSeq(derOid("1.2.840.113549.1.9.4"), derSet(derOctetString(md)));
      byte[] setForSigning = derSet(ctAttr, mdAttr);
      dataToSign = setForSigning;
      signedAttrsImplicit = setForSigning.clone();
      signedAttrsImplicit[0] = (byte) 0xA0;
    }

    byte[] sigAlgDer;
    Signature sig;
    if (pssSpec != null) {
      sigAlgDer = explicitSigAlgDer;
      sig = Signature.getInstance("RSASSA-PSS");
      sig.setParameter(pssSpec);
    } else if (signerCert.getPublicKey() instanceof ECPublicKey) {
      sigAlgDer = explicitSigAlgDer != null ? explicitSigAlgDer : derSeq(derOid("1.2.840.10045.4.3.2"));
      sig = Signature.getInstance("SHA256withECDSA");
    } else {
      sigAlgDer =
          explicitSigAlgDer != null
              ? explicitSigAlgDer
              : derSeq(derOid("1.2.840.113549.1.1.11"), derTlv(0x05, new byte[0]));
      sig = Signature.getInstance("SHA256withRSA");
    }
    sig.initSign(signerKey);
    sig.update(dataToSign);
    byte[] sigBytes = sig.sign();

    List<byte[]> siFields = new ArrayList<>();
    siFields.add(derInt(useSki ? BigInteger.valueOf(3) : BigInteger.ONE));
    siFields.add(sid);
    siFields.add(sha256AlgId);
    if (signedAttrsImplicit != null) {
      siFields.add(signedAttrsImplicit);
    }
    siFields.add(sigAlgDer);
    siFields.add(derOctetString(sigBytes));
    byte[] signerInfo = derSeq(siFields.toArray(byte[][]::new));

    List<byte[]> sdFields = new ArrayList<>();
    sdFields.add(derInt(useSki ? BigInteger.valueOf(3) : BigInteger.ONE));
    sdFields.add(derSet(sha256AlgId));
    sdFields.add(derSeq(derOid("1.2.840.113549.1.7.1"))); // detached eContentInfo
    if (extraCerts != null) {
      ByteArrayOutputStream certsBuf = new ByteArrayOutputStream();
      certsBuf.writeBytes(signerCert.getEncoded());
      for (X509Certificate c : extraCerts) {
        certsBuf.writeBytes(c.getEncoded());
      }
      sdFields.add(derTlv(0xA0, certsBuf.toByteArray()));
    }
    sdFields.add(derSet(signerInfo));

    byte[] signedData = derSeq(sdFields.toArray(byte[][]::new));
    return derSeq(derOid("1.2.840.113549.1.7.2"), derTlv(0xA0, signedData));
  }

  private static byte[] buildDetachedCmsWithRawSid(X509Certificate signerCert, byte[] rawSid)
      throws Exception {
    byte[] sha256AlgId = derSeq(derOid("2.16.840.1.101.3.4.2.1"), derTlv(0x05, new byte[0]));
    byte[] sigAlgDer = derSeq(derOid("1.2.840.113549.1.1.11"), derTlv(0x05, new byte[0]));
    byte[] signerInfo =
        derSeq(
            derInt(BigInteger.ONE),
            rawSid,
            sha256AlgId,
            sigAlgDer,
            derOctetString(new byte[32]));
    byte[] signedData =
        derSeq(
            derInt(BigInteger.ONE),
            derSet(sha256AlgId),
            derSeq(derOid("1.2.840.113549.1.7.1")),
            derTlv(0xA0, signerCert.getEncoded()),
            derSet(signerInfo));
    return derSeq(derOid("1.2.840.113549.1.7.2"), derTlv(0xA0, signedData));
  }

  private static byte[] buildRsaPssAlgId(
      String hashOid, String mgfHashOid, int saltLen, int trailerField) {
    byte[] hashAlg = derSeq(derOid(hashOid), derTlv(0x05, new byte[0]));
    byte[] mgfHashAlg = derSeq(derOid(mgfHashOid), derTlv(0x05, new byte[0]));
    byte[] mgfAlg = derSeq(derOid("1.2.840.113549.1.1.8"), mgfHashAlg);
    byte[] params =
        derSeq(
            derTlv(0xA0, hashAlg),
            derTlv(0xA1, mgfAlg),
            derTlv(0xA2, derInt(BigInteger.valueOf(saltLen))),
            derTlv(0xA3, derInt(BigInteger.valueOf(trailerField))));
    return derSeq(derOid("1.2.840.113549.1.1.10"), params);
  }

  private static byte[] sigAlgIdForName(String sigAlg) {
    return switch (sigAlg) {
      case "SHA256withRSA" -> derSeq(derOid("1.2.840.113549.1.1.11"), derTlv(0x05, new byte[0]));
      case "SHA256withECDSA" -> derSeq(derOid("1.2.840.10045.4.3.2"));
      default -> throw new IllegalArgumentException(sigAlg);
    };
  }

  private static byte[] derSeq(byte[]... items) {
    return derTlv(0x30, concat(items));
  }

  private static byte[] derSet(byte[]... items) {
    return derTlv(0x31, concat(items));
  }

  private static byte[] derOctetString(byte[] content) {
    return derTlv(0x04, content);
  }

  private static byte[] derInt(BigInteger v) {
    return derTlv(0x02, v.toByteArray());
  }

  private static byte[] derBitString(byte[] content, int unusedBits) {
    byte[] out = new byte[content.length + 1];
    out[0] = (byte) unusedBits;
    System.arraycopy(content, 0, out, 1, content.length);
    return derTlv(0x03, out);
  }

  private static byte[] derUtcTime(Instant t) {
    String s = DateTimeFormatter.ofPattern("yyMMddHHmmss'Z'").withZone(ZoneOffset.UTC).format(t);
    return derTlv(0x17, s.getBytes(StandardCharsets.US_ASCII));
  }

  private static byte[] derOid(String oid) {
    String[] parts = oid.split("\\.", -1);
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    out.write(Integer.parseInt(parts[0]) * 40 + Integer.parseInt(parts[1]));
    for (int i = 2; i < parts.length; i++) {
      long v = Long.parseLong(parts[i]);
      if (v == 0) {
        out.write(0);
        continue;
      }
      byte[] tmp = new byte[10];
      int n = 0;
      while (v > 0) {
        tmp[n++] = (byte) (v & 0x7f);
        v >>>= 7;
      }
      for (int j = n - 1; j >= 0; j--) {
        out.write(j == 0 ? tmp[j] : (tmp[j] | 0x80));
      }
    }
    return derTlv(0x06, out.toByteArray());
  }

  private static byte[] derTlv(int tag, byte[] content) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    out.write(tag);
    int len = content.length;
    if (len < 128) {
      out.write(len);
    } else if (len < 256) {
      out.write(0x81);
      out.write(len);
    } else if (len < 65536) {
      out.write(0x82);
      out.write((len >> 8) & 0xff);
      out.write(len & 0xff);
    } else {
      out.write(0x83);
      out.write((len >> 16) & 0xff);
      out.write((len >> 8) & 0xff);
      out.write(len & 0xff);
    }
    out.writeBytes(content);
    return out.toByteArray();
  }

  private static byte[] concat(byte[]... parts) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    for (byte[] p : parts) {
      out.writeBytes(p);
    }
    return out.toByteArray();
  }

  private static byte[] unsignedBytes(BigInteger v) {
    byte[] b = v.toByteArray();
    if (b.length > 1 && b[0] == 0) {
      return java.util.Arrays.copyOfRange(b, 1, b.length);
    }
    return b;
  }

  /** Minimal delegating X509Certificate overriding only getPublicKey() for weak-curve unit test. */
  private static final class DelegateCertWithPublicKey extends X509Certificate {
    private static final long serialVersionUID = 1L;
    private final X509Certificate delegate;
    private final PublicKey pubKey;

    DelegateCertWithPublicKey(X509Certificate delegate, PublicKey pubKey) {
      this.delegate = delegate;
      this.pubKey = pubKey;
    }

    @Override public PublicKey getPublicKey() { return pubKey; }
    @Override public byte[] getEncoded() throws CertificateEncodingException { return delegate.getEncoded(); }
    @Override public void checkValidity() throws java.security.cert.CertificateExpiredException, java.security.cert.CertificateNotYetValidException { delegate.checkValidity(); }
    @Override public void checkValidity(Date date) throws java.security.cert.CertificateExpiredException, java.security.cert.CertificateNotYetValidException { delegate.checkValidity(date); }
    @Override public int getVersion() { return delegate.getVersion(); }
    @Override public BigInteger getSerialNumber() { return delegate.getSerialNumber(); }
    @Override @SuppressWarnings("deprecation") public Principal getIssuerDN() { return delegate.getIssuerDN(); }
    @Override public X500Principal getIssuerX500Principal() { return delegate.getIssuerX500Principal(); }
    @Override @SuppressWarnings("deprecation") public Principal getSubjectDN() { return delegate.getSubjectDN(); }
    @Override public X500Principal getSubjectX500Principal() { return delegate.getSubjectX500Principal(); }
    @Override public Date getNotBefore() { return delegate.getNotBefore(); }
    @Override public Date getNotAfter() { return delegate.getNotAfter(); }
    @Override public byte[] getTBSCertificate() throws CertificateEncodingException { return delegate.getTBSCertificate(); }
    @Override public byte[] getSignature() { return delegate.getSignature(); }
    @Override public String getSigAlgName() { return delegate.getSigAlgName(); }
    @Override public String getSigAlgOID() { return delegate.getSigAlgOID(); }
    @Override public byte[] getSigAlgParams() { return delegate.getSigAlgParams(); }
    @Override public boolean[] getIssuerUniqueID() { return delegate.getIssuerUniqueID(); }
    @Override public boolean[] getSubjectUniqueID() { return delegate.getSubjectUniqueID(); }
    @Override public boolean[] getKeyUsage() { return delegate.getKeyUsage(); }
    @Override public int getBasicConstraints() { return delegate.getBasicConstraints(); }
    @Override public void verify(PublicKey key) throws java.security.cert.CertificateException, java.security.NoSuchAlgorithmException, java.security.InvalidKeyException, java.security.NoSuchProviderException, java.security.SignatureException { delegate.verify(key); }
    @Override public void verify(PublicKey key, String sigProvider) throws java.security.cert.CertificateException, java.security.NoSuchAlgorithmException, java.security.InvalidKeyException, java.security.NoSuchProviderException, java.security.SignatureException { delegate.verify(key, sigProvider); }
    @Override public String toString() { return delegate.toString(); }
    @Override public boolean hasUnsupportedCriticalExtension() { return delegate.hasUnsupportedCriticalExtension(); }
    @Override public Set<String> getCriticalExtensionOIDs() { return delegate.getCriticalExtensionOIDs(); }
    @Override public Set<String> getNonCriticalExtensionOIDs() { return delegate.getNonCriticalExtensionOIDs(); }
    @Override public byte[] getExtensionValue(String oid) { return delegate.getExtensionValue(oid); }
  }
}
