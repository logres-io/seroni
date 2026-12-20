package io.logres.seroni.mail;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.conformance.JsonVectors;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * {@code conformance/mail/smtp.json}: what {@code mail.driver=smtp} sends for a mail row, byte for
 * byte (headers and their order, quoted-printable bodies, RFC 2047 words, CRLF, multipart layout),
 * and the {@code mail.smtp.from} values refused at start-up.
 */
class SmtpMessageVectorTest {

  private static final String BOUNDARY = "BOUNDARY";

  @Test
  void everyCaseIsTheMessageOfTheVector() {
    JsonNode cases = JsonVectors.read("mail/smtp.json").get("cases");
    assertThat(cases).isNotEmpty();
    for (JsonNode c : cases) {
      String from = c.get("from").asString();
      assertThat(SmtpDelivery.extractEnvelopeAddress(from)).as(c.get("name").asString() + ": envelope").isEqualTo(c.get("envelope").asString());
      assertThat(SmtpMessage.build(from, c.get("payload"), BOUNDARY))
          .as(c.get("name").asString() + ": message")
          .isEqualTo(c.get("message").asString());
    }
  }

  @Test
  void everyInvalidFromIsRefused() {
    JsonNode invalid = JsonVectors.read("mail/smtp.json").get("invalidFrom");
    assertThat(invalid).isNotEmpty();
    for (JsonNode from : invalid) {
      assertThatThrownBy(() -> SmtpDelivery.extractEnvelopeAddress(from.asString()))
          .as("from '%s'", from.asString())
          .isInstanceOf(IllegalArgumentException.class);
    }
  }
}
