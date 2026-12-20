package io.logres.seroni.auth;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

/**
 * The remembered login hint lowers ASCII letters only and counts its limit in UTF-8 bytes, so Go,
 * Java, Rust and TypeScript keep the same hint for the same email.
 */
class LoginHintTest {

  @Test
  void lowersAsciiOnlyAndCountsBytes() {
    assertThat(Cookies.sanitizeLoginHint("  Ada@Example.TEST ")).isEqualTo("ada@example.test");
    assertThat(Cookies.sanitizeLoginHint("ÄDA@Example.test")).isEqualTo("Äda@example.test");
    assertThat(Cookies.sanitizeLoginHint("ǅA@example.test")).isEqualTo("ǅa@example.test");
    assertThat(Cookies.sanitizeLoginHint("ada@example.test@x")).isNull();
    assertThat(Cookies.sanitizeLoginHint("a da@example.test")).isNull();
    assertThat(Cookies.sanitizeLoginHint("@example.test")).isNull();
    // 163 characters but 322 UTF-8 bytes: refused (the limit is bytes, not characters).
    assertThat(Cookies.sanitizeLoginHint("é".repeat(159) + "@x.y")).isNull();
    assertThat(Cookies.sanitizeLoginHint("a".repeat(314) + "@x.test")).isNull();
    assertThat(Cookies.sanitizeLoginHint("a".repeat(313) + "@x.test"))
        .isEqualTo("a".repeat(313) + "@x.test");
  }
}
