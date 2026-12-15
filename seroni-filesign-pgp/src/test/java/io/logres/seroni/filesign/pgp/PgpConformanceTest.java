package io.logres.seroni.filesign.pgp;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.filesign.FileSignException;
import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.List;
import org.bouncycastle.openpgp.PGPPublicKeyRingCollection;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** Verifies Java {@link PgpVerifier} against shared {@code conformance/filesign/pgp.json}. */
class PgpConformanceTest {

  private static final JsonMapper JSON = JsonMapper.builder().build();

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
              kr, pin.isEmpty() ? List.of() : List.of(pin), false, 0);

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
