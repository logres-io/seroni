package io.logres.seroni.protect;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.core.LogCapture;
import java.io.ByteArrayOutputStream;
import java.io.NotSerializableException;
import java.io.ObjectOutputStream;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.json.JsonMapper;

/** The value type (data-protection contract section 5): it never prints, never logs and is never serialised. */
class ProtectedValueTest {

  static final String PLAINTEXT = "8001015009087-PLAINTEXT";

  /** How an application holds a protected value: in a type of its own. */
  record Customer(String id, ProtectedValue identityNumber) {}

  /** A response type holds a plain string the handler filled with reveal, after the permission check. */
  record CustomerView(String id, String identityNumber) {}

  private static void noPlaintext(String text) {
    assertThat(text)
        .doesNotContain(PLAINTEXT)
        .doesNotContain(HexFormat.of().formatHex(PLAINTEXT.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
  }

  @Test
  void aValueNeverPrints() {
    ProtectedValue v = ProtectedValue.of(PLAINTEXT);
    Customer c = new Customer("cus_1", v);
    for (Object arg : List.of(v, c, List.of(v), Map.of("k", v), Optional.of(v), new Object[] {v}, new Opening.Opened(v))) {
      for (String format : List.of("%s", "%S", "%10s", "%-30s", "%h", "%b")) {
        noPlaintext(String.format(Locale.ROOT, format, arg));
      }
      noPlaintext(String.valueOf(arg));
      noPlaintext("customer " + arg);
    }
    assertThat(String.valueOf(v)).isEqualTo("Protected[****]");
    assertThat(c.toString()).isEqualTo("Customer[id=cus_1, identityNumber=Protected[****]]");
    noPlaintext(new IllegalStateException("customer " + v + " could not be saved").getMessage());
    // the one named call
    assertThat(v.reveal()).isEqualTo(PLAINTEXT);
  }

  @Test
  void aValueNeverReachesALogLine() {
    ProtectedValue v = ProtectedValue.of(PLAINTEXT);
    Logger log = LoggerFactory.getLogger(ProtectedValueTest.class);
    try (LogCapture logs = LogCapture.start()) {
      log.info("saved {} {} {}", v, new Customer("cus_1", v), List.of(v));
      log.error("failed for {}", v, new IllegalStateException("for " + v));
      noPlaintext(logs.text());
      assertThat(logs.text()).contains("Protected[****]");
    }
  }

  @Test
  void aValueRefusesToBeSerialised() throws Exception {
    ProtectedValue v = ProtectedValue.of(PLAINTEXT);
    JsonMapper json = JsonMapper.builder().build();
    for (Object arg : List.of(v, new Customer("cus_1", v), List.of(v), Map.of("k", v))) {
      assertThatThrownBy(() -> json.writeValueAsString(arg))
          .isInstanceOf(JacksonException.class)
          .satisfies(e -> noPlaintext(String.valueOf(e.getMessage())));
    }
    // nor read from JSON: the handler wraps the request's string with ProtectedValue.of
    assertThatThrownBy(() -> json.readValue("\"" + PLAINTEXT + "\"", ProtectedValue.class))
        .isInstanceOf(JacksonException.class)
        .satisfies(e -> noPlaintext(String.valueOf(e.getMessage())));
    try (ObjectOutputStream out = new ObjectOutputStream(new ByteArrayOutputStream())) {
      assertThatThrownBy(() -> out.writeObject(v)).isInstanceOf(NotSerializableException.class);
    }
    // a response type holds a plain string the handler filled with reveal, after the permission check
    assertThat(json.writeValueAsString(new CustomerView("cus_1", v.reveal()))).contains(PLAINTEXT);
  }

  @Test
  void valuesCompareByContent() {
    ProtectedValue a = ProtectedValue.of(PLAINTEXT);
    ProtectedValue b = ProtectedValue.of(PLAINTEXT);
    assertThat(a).isEqualTo(b);
    assertThat(b).isEqualTo(a);
    assertThat(a.hashCode()).isEqualTo(ProtectedValue.of("other").hashCode());
    for (String other : List.of("", PLAINTEXT + "x", PLAINTEXT.substring(1), PLAINTEXT.toLowerCase(Locale.ROOT))) {
      assertThat(a).isNotEqualTo(ProtectedValue.of(other));
    }
    assertThat(a).isNotEqualTo(PLAINTEXT);
    assertThat(ProtectedValue.of("")).isEqualTo(ProtectedValue.of(""));
  }
}
