package io.logres.seroni.httpclient;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.httpclient.CircuitBreaker.Admission;
import io.logres.seroni.httpclient.CircuitBreaker.Admitted;
import io.logres.seroni.httpclient.CircuitBreaker.Permit;
import io.logres.seroni.httpclient.CircuitBreaker.Refused;
import io.logres.seroni.httpclient.CircuitBreakerPolicy.Outcome;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import java.util.concurrent.atomic.AtomicLong;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Compares the breaker with {@code conformance/httpclient/circuit-breaker.json} (resilience contract
 * section 5). Go writes that file; this test only reads it and never rewrites it.
 */
class CircuitBreakerVectorTest {

  static final JsonNode DOC = read();

  static JsonNode read() {
    Path dir = Path.of("").toAbsolutePath();
    while (dir != null) {
      Path candidate = dir.resolve("conformance");
      if (Files.isRegularFile(candidate.resolve("README.md"))) {
        try {
          return JsonMapper.builder().build().readTree(Files.readString(candidate.resolve("httpclient/circuit-breaker.json"), StandardCharsets.UTF_8));
        } catch (IOException e) {
          throw new java.io.UncheckedIOException(e);
        }
      }
      dir = dir.getParent();
    }
    throw new IllegalStateException("no conformance/README.md above the working directory");
  }

  /** The defaults with the vector's fields (durations as {@code <name>Ms}) laid over them. */
  static CircuitBreakerPolicy policy(JsonNode overlay) {
    CircuitBreakerPolicy.Builder b = CircuitBreakerPolicy.builder();
    JsonNode d = DOC.get("defaults");
    JsonNode o = overlay;
    b.failureRateThreshold(pick(o, d, "failureRateThreshold"));
    b.minimumAttempts(pick(o, d, "minimumAttempts"));
    b.windowSize(pick(o, d, "windowSize"));
    b.windowAge(Duration.ofMillis(pick(o, d, "windowAgeMs")));
    b.openDuration(Duration.ofMillis(pick(o, d, "openDurationMs")));
    b.maxOpenDuration(Duration.ofMillis(pick(o, d, "maxOpenDurationMs")));
    b.halfOpenProbes(pick(o, d, "halfOpenProbes"));
    b.successesToClose(pick(o, d, "successesToClose"));
    JsonNode statuses = o.has("failureStatuses") ? o.get("failureStatuses") : d.get("failureStatuses");
    java.util.Set<Integer> set = new TreeSet<>();
    statuses.forEach(n -> set.add(n.asInt()));
    b.failureStatuses(set);
    return b.build();
  }

  static int pick(JsonNode overlay, JsonNode defaults, String field) {
    return (overlay.has(field) ? overlay.get(field) : defaults.get(field)).asInt();
  }

  @Test
  void theDefaultsAreTheVectorsDefaults() {
    JsonNode d = DOC.get("defaults");
    CircuitBreakerPolicy p = CircuitBreakerPolicy.defaults();
    assertThat(p.failureRateThreshold()).isEqualTo(d.get("failureRateThreshold").asInt());
    assertThat(p.minimumAttempts()).isEqualTo(d.get("minimumAttempts").asInt());
    assertThat(p.windowSize()).isEqualTo(d.get("windowSize").asInt());
    assertThat(p.windowAge().toMillis()).isEqualTo(d.get("windowAgeMs").asLong());
    assertThat(p.openDuration().toMillis()).isEqualTo(d.get("openDurationMs").asLong());
    assertThat(p.maxOpenDuration().toMillis()).isEqualTo(d.get("maxOpenDurationMs").asLong());
    assertThat(p.halfOpenProbes()).isEqualTo(d.get("halfOpenProbes").asInt());
    assertThat(p.successesToClose()).isEqualTo(d.get("successesToClose").asInt());
    List<Integer> statuses = new ArrayList<>();
    d.get("failureStatuses").forEach(n -> statuses.add(n.asInt()));
    assertThat(p.failureStatuses()).containsExactlyInAnyOrderElementsOf(statuses);
    assertThat(p.enabled()).isTrue();
    assertThat(CircuitBreakerPolicy.none().enabled()).isFalse();
    assertThat(policy(JsonMapper.builder().build().createObjectNode())).isEqualTo(p);
  }

  @TestFactory
  List<DynamicTest> policyChecks() {
    List<DynamicTest> tests = new ArrayList<>();
    int i = 0;
    for (JsonNode check : DOC.get("policyChecks")) {
      JsonNode overlay = check.get("policy");
      boolean accepted = check.get("accepted").asBoolean();
      tests.add(
          DynamicTest.dynamicTest(
              "#" + i++ + " " + overlay + (accepted ? " is accepted" : " is refused"),
              () -> {
                if (accepted) {
                  assertThat(policy(overlay)).isNotNull();
                } else {
                  assertThatThrownBy(() -> policy(overlay)).isInstanceOf(IllegalArgumentException.class);
                }
              }));
    }
    return tests;
  }

  @TestFactory
  List<DynamicTest> outcomes() {
    List<DynamicTest> tests = new ArrayList<>();
    int i = 0;
    for (JsonNode entry : DOC.get("outcomes")) {
      CircuitBreakerPolicy policy = entry.has("policy") ? policy(entry.get("policy")) : CircuitBreakerPolicy.defaults();
      Outcome expected = Outcome.valueOf(entry.get("outcome").asText().toUpperCase(java.util.Locale.ROOT));
      String what = entry.has("status") ? "status " + entry.get("status").asInt() : "kind " + entry.get("kind").asText();
      tests.add(
          DynamicTest.dynamicTest(
              "#" + i++ + " " + what + (entry.has("policy") ? " under " + entry.get("policy") : "") + " is " + expected,
              () -> assertThat(classify(policy, entry)).isEqualTo(expected)));
    }
    return tests;
  }

  private static Outcome classify(CircuitBreakerPolicy policy, JsonNode entry) {
    if (entry.has("status")) {
      return policy.classify(entry.get("status").asInt(), null);
    }
    return switch (entry.get("kind").asText()) {
      case "connect" -> policy.classify(0, HttpClientException.Kind.CONNECT);
      case "timeout" -> policy.classify(0, HttpClientException.Kind.TIMEOUT);
      case "io" -> policy.classify(0, HttpClientException.Kind.IO);
      case "canceled" -> policy.classify(0, HttpClientException.Kind.INTERRUPTED);
      case "closed" -> CircuitBreakerPolicy.classifyEngineClosed();
      case "response_too_large" -> policy.classify(0, HttpClientException.Kind.RESPONSE_TOO_LARGE);
      default -> throw new IllegalStateException("unknown kind " + entry.get("kind"));
    };
  }

  @TestFactory
  List<DynamicTest> cases() {
    List<DynamicTest> tests = new ArrayList<>();
    for (JsonNode c : DOC.get("cases")) {
      tests.add(DynamicTest.dynamicTest(c.get("name").asText(), () -> run(c)));
    }
    return tests;
  }

  private static void run(JsonNode c) {
    AtomicLong clock = new AtomicLong();
    CircuitBreaker breaker = new CircuitBreaker("vector", policy(c.get("policy")), clock::get, CircuitObserver.NONE);
    Map<String, Permit> permits = new HashMap<>();
    int n = 0;
    for (JsonNode step : c.get("steps")) {
      String where = "step " + n++ + " " + step;
      clock.set(Duration.ofMillis(step.get("at").asLong()).toNanos());
      JsonNode expect = step.get("expect");
      switch (step.get("op").asText()) {
        case "acquire" -> {
          Admission a = breaker.acquire();
          String kind = expect.get("permit").asText();
          switch (a) {
            case Admitted admitted -> {
              assertThat(kind).as(where).isEqualTo(admitted.permit().probe() ? "probe" : "normal");
              assertThat(expect.has("retryAfterMs")).as(where).isFalse();
              permits.put(step.get("as").asText(), admitted.permit());
            }
            case Refused refused -> {
              assertThat(kind).as(where).isEqualTo("refused");
              if (expect.has("retryAfterMs")) {
                assertThat(refused.retryAfter()).as(where).isNotNull();
                assertThat(refused.retryAfter().toNanos()).as(where).isEqualTo(Duration.ofMillis(expect.get("retryAfterMs").asLong()).toNanos());
              } else {
                assertThat(refused.retryAfter()).as(where).isNull();
              }
            }
          }
        }
        case "record" -> {
          Permit p = permits.get(step.get("permit").asText());
          assertThat(p).as(where).isNotNull();
          breaker.record(p, Outcome.valueOf(step.get("outcome").asText().toUpperCase(java.util.Locale.ROOT)));
        }
        case "reset" -> breaker.reset();
        default -> throw new IllegalStateException("unknown op in " + where);
      }
      assertThat(breaker.state().name()).as(where).isEqualTo(expect.get("state").asText());
    }
  }
}
