package io.logres.seroni.filesign.pgp;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.filesign.FileSignException;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import org.bouncycastle.openpgp.PGPPublicKeyRingCollection;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** Verifies Java {@link PgpVerifier} against the shared {@code conformance/filesign/pgp*.json}. */
class PgpConformanceTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  private record Case(
      String name,
      String publicKeyAsc,
      boolean inline,
      String signatureBase64,
      String payloadBase64,
      boolean allowLegacySha1,
      String expect) {
    @Override
    public String toString() {
      return name;
    }
  }

  private record Vector(Instant now, List<Case> cases) {}

  static Stream<Arguments> cases() throws Exception {
    List<Arguments> out = new ArrayList<>();
    for (var file : Map.of("pgp-keys", 12, "pgp-forms", 47, "pgp-rules", 24).entrySet()) {
      Vector v = JSON.readValue(Conformance.read("filesign/" + file.getKey() + ".json"), Vector.class);
      assertThat(v.cases()).hasSizeGreaterThanOrEqualTo(file.getValue());
      for (Case c : v.cases()) {
        out.add(Arguments.of(file.getKey(), v.now(), c));
      }
    }
    return out.stream();
  }

  @ParameterizedTest(name = "{0} {2}")
  @MethodSource("cases")
  void keysAndForms(String file, Instant now, Case c) throws Exception {
    byte[] signature = Base64.getDecoder().decode(c.signatureBase64());
    byte[] payload = Base64.getDecoder().decode(c.payloadBase64() == null ? "" : c.payloadBase64());
    PgpVerifier.VerifyOptions opts =
        new PgpVerifier.VerifyOptions(
            PgpVerifier.parseKeyRing(c.publicKeyAsc().getBytes(StandardCharsets.UTF_8)),
            List.of(),
            c.allowLegacySha1(),
            0,
            now);
    String got = "valid";
    try {
      if (c.inline()) {
        assertThat(PgpVerifier.verifyInline(signature, opts).payload()).isEqualTo(payload);
      } else {
        PgpVerifier.verifyDetached(signature, new ByteArrayInputStream(payload), opts);
      }
    } catch (FileSignException e) {
      got = e.reason();
    }
    assertThat(got).isEqualTo(c.expect());
  }

  private record Message(
      String name, String publicKeyAsc, String messageBase64, String expect, String signer) {
    @Override
    public String toString() {
      return name;
    }
  }

  private record Messages(Instant now, String payloadBase64, List<Message> cases) {}

  static Stream<Arguments> messages() throws Exception {
    Messages v = JSON.readValue(Conformance.read("filesign/pgp-messages.json"), Messages.class);
    assertThat(v.cases()).hasSizeGreaterThanOrEqualTo(8);
    return v.cases().stream().map(c -> Arguments.of(c, v.now(), v.payloadBase64()));
  }

  @ParameterizedTest(name = "{0}")
  @MethodSource("messages")
  void messagesWithSeveralSigners(Message c, Instant now, String payloadBase64) throws Exception {
    PgpVerifier.VerifyOptions opts =
        new PgpVerifier.VerifyOptions(
            PgpVerifier.parseKeyRing(c.publicKeyAsc().getBytes(StandardCharsets.UTF_8)),
            List.of(),
            false,
            0,
            now);
    String got = "valid";
    try {
      PgpVerifier.InlineResult res =
          PgpVerifier.verifyInline(Base64.getDecoder().decode(c.messageBase64()), opts);
      assertThat(res.payload()).isEqualTo(Base64.getDecoder().decode(payloadBase64));
      assertThat(res.verified().fingerprint()).isEqualTo(c.signer());
    } catch (FileSignException e) {
      got = e.reason();
    }
    assertThat(got).isEqualTo(c.expect());
  }

  @Test
  void pgpConformanceVectors() throws Exception {
    JsonNode v = JSON.readTree(Conformance.read("filesign/pgp.json"));
    PGPPublicKeyRingCollection kr =
        PgpVerifier.parseKeyRing(v.path("publicKeyAsc").asString().getBytes(StandardCharsets.UTF_8));

    for (JsonNode c : v.path("cases")) {
      String name = c.path("name").asString();
      byte[] sigBytes = Base64.getDecoder().decode(c.path("signatureBase64").asString());
      boolean inline = c.path("inline").asBoolean(false);
      String pin = c.path("pinFingerprint").asString("");
      PgpVerifier.VerifyOptions opts =
          new PgpVerifier.VerifyOptions(
              kr,
              pin.isEmpty() ? List.of() : List.of(pin),
              false,
              0,
              Instant.parse(v.path("now").asString()));

      String got;
      try {
        if (inline) {
          PgpVerifier.InlineResult res = PgpVerifier.verifyInline(sigBytes, opts);
          if (c.hasNonNull("payloadBase64")) {
            String want =
                new String(
                        Base64.getDecoder().decode(c.path("payloadBase64").asString()),
                        StandardCharsets.UTF_8)
                    .trim();
            assertThat(new String(res.payload(), StandardCharsets.UTF_8).trim())
                .as(name + " payload")
                .isEqualTo(want);
          }
        } else {
          byte[] payload = Base64.getDecoder().decode(c.path("payloadBase64").asString());
          PgpVerifier.verifyDetached(sigBytes, new ByteArrayInputStream(payload), opts);
        }
        got = "valid";
      } catch (FileSignException ex) {
        got = ex.reason();
      }
      assertThat(got).as(name).isEqualTo(c.path("expect").asString());
    }
  }
}
