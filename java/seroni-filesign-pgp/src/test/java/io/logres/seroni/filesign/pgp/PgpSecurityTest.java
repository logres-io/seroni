package io.logres.seroni.filesign.pgp;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.filesign.FileSignException;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.time.Instant;
import java.util.Date;
import java.util.List;
import org.bouncycastle.bcpg.BCPGOutputStream;
import org.bouncycastle.bcpg.CompressionAlgorithmTags;
import org.bouncycastle.bcpg.HashAlgorithmTags;
import org.bouncycastle.bcpg.PublicKeyAlgorithmTags;
import org.bouncycastle.bcpg.SignatureSubpacket;
import org.bouncycastle.bcpg.sig.KeyFlags;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.bouncycastle.openpgp.PGPCompressedDataGenerator;
import org.bouncycastle.openpgp.PGPKeyPair;
import org.bouncycastle.openpgp.PGPKeyRingGenerator;
import org.bouncycastle.openpgp.PGPLiteralData;
import org.bouncycastle.openpgp.PGPLiteralDataGenerator;
import org.bouncycastle.openpgp.PGPPublicKey;
import org.bouncycastle.openpgp.PGPPublicKeyRing;
import org.bouncycastle.openpgp.PGPPublicKeyRingCollection;
import org.bouncycastle.openpgp.PGPSignature;
import org.bouncycastle.openpgp.PGPSignatureGenerator;
import org.bouncycastle.openpgp.PGPSignatureSubpacketGenerator;
import org.bouncycastle.openpgp.operator.jcajce.JcaPGPContentSignerBuilder;
import org.bouncycastle.openpgp.operator.jcajce.JcaPGPDigestCalculatorProviderBuilder;
import org.bouncycastle.openpgp.operator.jcajce.JcaPGPKeyPair;
import org.junit.jupiter.api.Test;

/** Security regression tests for {@link PgpVerifier}. */
class PgpSecurityTest {

  private static final BouncyCastleProvider BC = new BouncyCastleProvider();
  private static final byte[] PAYLOAD = "signed payload\n".getBytes(StandardCharsets.UTF_8);
  private static final Date FIXED_TIME = Date.from(Instant.parse("2026-12-09T12:00:00Z"));

  private record TestKey(PGPKeyPair keyPair, PGPPublicKeyRingCollection keyRing) {}

  @SuppressWarnings("deprecation")
  private static TestKey generateKey() throws Exception {
    KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
    kpg.initialize(2048);
    KeyPair kp = kpg.generateKeyPair();
    PGPKeyPair pgpKp = new JcaPGPKeyPair(PublicKeyAlgorithmTags.RSA_GENERAL, kp, FIXED_TIME);
    PGPSignatureSubpacketGenerator flags = new PGPSignatureSubpacketGenerator();
    flags.setKeyFlags(true, KeyFlags.CERTIFY_OTHER | KeyFlags.SIGN_DATA);
    PGPKeyRingGenerator gen =
        new PGPKeyRingGenerator(
            PGPSignature.POSITIVE_CERTIFICATION,
            pgpKp,
            "test@example.com",
            new JcaPGPDigestCalculatorProviderBuilder().setProvider(BC).build().get(HashAlgorithmTags.SHA256),
            flags.generate(),
            null,
            new JcaPGPContentSignerBuilder(pgpKp.getPublicKey().getAlgorithm(), HashAlgorithmTags.SHA256)
                .setProvider(BC),
            null);
    PGPPublicKeyRing pubRing = gen.generatePublicKeyRing();
    return new TestKey(pgpKp, new PGPPublicKeyRingCollection(List.of(pubRing)));
  }

  @SuppressWarnings("deprecation")
  private static byte[] buildBinaryInline(
      PGPKeyPair keyPair,
      int onePassHashAlg,
      int trailingSigHashAlg,
      boolean compress,
      boolean appendTrailingInside,
      boolean appendTrailingOutside)
      throws Exception {
    ByteArrayOutputStream raw = new ByteArrayOutputStream();
    PGPCompressedDataGenerator compGen =
        compress ? new PGPCompressedDataGenerator(CompressionAlgorithmTags.ZLIB) : null;
    // Use partial-body-length framing when compressing so subsequent outer packets are delimited.
    OutputStream target = compGen != null ? compGen.open(raw, new byte[4096]) : raw;
    try (BCPGOutputStream bcpg = new BCPGOutputStream(target)) {
      PGPSignatureGenerator opsGen =
          new PGPSignatureGenerator(
              new JcaPGPContentSignerBuilder(
                      keyPair.getPublicKey().getAlgorithm(), onePassHashAlg)
                  .setProvider(BC));
      opsGen.init(PGPSignature.BINARY_DOCUMENT, keyPair.getPrivateKey());
      opsGen.generateOnePassVersion(false).encode(bcpg);

      PGPSignatureGenerator sigGen;
      if (trailingSigHashAlg == onePassHashAlg) {
        sigGen = opsGen;
      } else {
        sigGen =
            new PGPSignatureGenerator(
                new JcaPGPContentSignerBuilder(
                        keyPair.getPublicKey().getAlgorithm(), trailingSigHashAlg)
                    .setProvider(BC));
        sigGen.init(PGPSignature.BINARY_DOCUMENT, keyPair.getPrivateKey());
      }

      PGPLiteralDataGenerator litGen = new PGPLiteralDataGenerator();
      try (OutputStream litOut =
          litGen.open(bcpg, PGPLiteralData.BINARY, "data.txt", PAYLOAD.length, FIXED_TIME)) {
        litOut.write(PAYLOAD);
        sigGen.update(PAYLOAD);
      }
      sigGen.generate().encode(bcpg);

      if (appendTrailingInside) {
        PGPLiteralDataGenerator extraGen = new PGPLiteralDataGenerator();
        byte[] extra = "unsigned smuggled data".getBytes(StandardCharsets.UTF_8);
        try (OutputStream extraOut =
            extraGen.open(bcpg, PGPLiteralData.BINARY, "extra.txt", extra.length, FIXED_TIME)) {
          extraOut.write(extra);
        }
      }
    }
    if (compGen != null) {
      compGen.close();
    }
    if (appendTrailingOutside) {
      try (BCPGOutputStream outerBcpg = new BCPGOutputStream(raw)) {
        PGPLiteralDataGenerator extraGen = new PGPLiteralDataGenerator();
        byte[] extra = "unsigned outer data".getBytes(StandardCharsets.UTF_8);
        try (OutputStream extraOut =
            extraGen.open(outerBcpg, PGPLiteralData.BINARY, "outer.txt", extra.length, FIXED_TIME)) {
          extraOut.write(extra);
        }
      }
    }
    return raw.toByteArray();
  }

  @Test
  void binaryInlineRejectsWeakHashOnTrailingSignaturePacket() throws Exception {
    TestKey tk = generateKey();
    PgpVerifier.VerifyOptions opts = new PgpVerifier.VerifyOptions(tk.keyRing(), List.of(), false, 0);

    // Sanity check: matching SHA-256 verifies
    byte[] valid =
        buildBinaryInline(
            tk.keyPair(), HashAlgorithmTags.SHA256, HashAlgorithmTags.SHA256, false, false, false);
    PgpVerifier.InlineResult ok = PgpVerifier.verifyInline(valid, opts);
    assertThat(ok.payload()).isEqualTo(PAYLOAD);

    // One-pass header claims SHA-256, but trailing signature packet uses SHA-1 -> UNSUPPORTED_ALG
    byte[] mismatchedWeak =
        buildBinaryInline(
            tk.keyPair(), HashAlgorithmTags.SHA256, HashAlgorithmTags.SHA1, false, false, false);
    assertThatThrownBy(() -> PgpVerifier.verifyInline(mismatchedWeak, opts))
        .isInstanceOf(FileSignException.class)
        .extracting(e -> ((FileSignException) e).reason())
        .isEqualTo(FileSignException.REASON_UNSUPPORTED_ALG);
  }

  @Test
  void binaryInlineRejectsUnexpectedTrailingPacket() throws Exception {
    TestKey tk = generateKey();
    PgpVerifier.VerifyOptions opts = new PgpVerifier.VerifyOptions(tk.keyRing(), List.of(), false, 0);

    // Uncompressed with trailing literal packet after signature -> MALFORMED
    byte[] withTrailing =
        buildBinaryInline(
            tk.keyPair(), HashAlgorithmTags.SHA256, HashAlgorithmTags.SHA256, false, true, false);
    assertThatThrownBy(() -> PgpVerifier.verifyInline(withTrailing, opts))
        .isInstanceOf(FileSignException.class)
        .extracting(e -> ((FileSignException) e).reason())
        .isEqualTo(FileSignException.REASON_MALFORMED);

    // Compressed with trailing literal packet inside compressed stream -> MALFORMED
    byte[] compressedTrailingInside =
        buildBinaryInline(
            tk.keyPair(), HashAlgorithmTags.SHA256, HashAlgorithmTags.SHA256, true, true, false);
    assertThatThrownBy(() -> PgpVerifier.verifyInline(compressedTrailingInside, opts))
        .isInstanceOf(FileSignException.class)
        .extracting(e -> ((FileSignException) e).reason())
        .isEqualTo(FileSignException.REASON_MALFORMED);

    // Compressed with trailing literal packet outside compressed stream -> MALFORMED
    byte[] compressedTrailingOutside =
        buildBinaryInline(
            tk.keyPair(), HashAlgorithmTags.SHA256, HashAlgorithmTags.SHA256, true, false, true);
    assertThatThrownBy(() -> PgpVerifier.verifyInline(compressedTrailingOutside, opts))
        .isInstanceOf(FileSignException.class)
        .extracting(e -> ((FileSignException) e).reason())
        .isEqualTo(FileSignException.REASON_MALFORMED);
  }

  @Test
  void refusesAMessageWhoseFirstPacketNamesAnotherSigner() throws Exception {
    TestKey key = generateKey();
    byte[] message =
        buildBinaryInline(
            key.keyPair(), HashAlgorithmTags.SHA256, HashAlgorithmTags.SHA256, false, false, false);
    PgpVerifier.VerifyOptions opts =
        new PgpVerifier.VerifyOptions(
            key.keyRing(), List.of(), false, 0, Instant.now().plusSeconds(60));
    assertThat(PgpVerifier.verifyInline(message, opts).payload()).isEqualTo(PAYLOAD);
    // Header (2), version, type, hash, algorithm: then the key id.
    message[7] ^= 1;
    assertThatThrownBy(() -> PgpVerifier.verifyInline(message, opts))
        .isInstanceOfSatisfying(
            FileSignException.class,
            e -> assertThat(e.reason()).isEqualTo(FileSignException.REASON_INVALID_SIGNATURE));
  }

  @Test
  void passesOverASignatureWithACriticalFieldThatIsNotKnown() throws Exception {
    TestKey key = generateKey();
    PgpVerifier.VerifyOptions opts =
        new PgpVerifier.VerifyOptions(
            key.keyRing(), List.of(), false, 0, Instant.now().plusSeconds(60));
    PgpVerifier.verifyDetached(detached(key, false), new ByteArrayInputStream(PAYLOAD), opts);
    byte[] signature = detached(key, true);
    assertThatThrownBy(
            () -> PgpVerifier.verifyDetached(signature, new ByteArrayInputStream(PAYLOAD), opts))
        .isInstanceOfSatisfying(
            FileSignException.class,
            e -> assertThat(e.reason()).isEqualTo(FileSignException.REASON_UNTRUSTED_SIGNER));
  }

  private static byte[] detached(TestKey key, boolean critical) throws Exception {
    PGPPublicKey pub = key.keyPair().getPublicKey();
    PGPSignatureGenerator gen =
        new PGPSignatureGenerator(
            new JcaPGPContentSignerBuilder(pub.getAlgorithm(), HashAlgorithmTags.SHA256)
                .setProvider(BC),
            pub);
    gen.init(PGPSignature.BINARY_DOCUMENT, key.keyPair().getPrivateKey());
    PGPSignatureSubpacketGenerator fields = new PGPSignatureSubpacketGenerator();
    fields.setSignatureCreationTime(false, FIXED_TIME);
    fields.setIssuerFingerprint(false, pub);
    fields.addCustomSubpacket(new SignatureSubpacket(99, critical, false, new byte[] {1}) {});
    gen.setHashedSubpackets(fields.generate());
    gen.update(PAYLOAD);
    return gen.generate().getEncoded();
  }
}
