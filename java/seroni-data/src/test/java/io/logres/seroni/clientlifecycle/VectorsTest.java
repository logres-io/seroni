package io.logres.seroni.clientlifecycle;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;
import tools.jackson.databind.JsonNode;

/**
 * The vectors of {@code conformance/client-lifecycle}: the transition table (contract section 5)
 * and the gate (section 8), run against the pure decisions the use case and the gate are made of.
 * The files were written for the Go build; Java reads them unchanged.
 */
class VectorsTest {

  private static JsonNode read(String name) throws Exception {
    Path file = Path.of("..", "..", "conformance", "client-lifecycle", name);
    return LifecycleJson.MAPPER.readTree(Files.readString(file));
  }

  private static @Nullable String text(JsonNode n) {
    String s = n.asString("");
    return s.isEmpty() ? null : s;
  }

  private static @Nullable Instant instant(JsonNode n) {
    String s = n.asString("");
    return s.isEmpty() ? null : Instant.parse(s);
  }

  @Test
  void theFilesHaveTheirCases() throws Exception {
    assertThat(read("transitions.json").path("cases").size()).isGreaterThanOrEqualTo(30);
    assertThat(read("gate.json").path("cases").size()).isGreaterThanOrEqualTo(12);
  }

  @TestFactory
  List<DynamicTest> transitions() throws Exception {
    List<DynamicTest> out = new ArrayList<>();
    for (JsonNode c : read("transitions.json").path("cases")) {
      out.add(DynamicTest.dynamicTest(c.path("name").asString(), () -> transition(c)));
    }
    return out;
  }

  private static void transition(JsonNode c) {
    JsonNode r = c.path("row");
    Transitions.RowFacts row =
        r.isNull() || r.isMissingNode()
            ? null
            : new Transitions.RowFacts(
                ClientState.valueOf(r.path("state").asString()),
                r.path("platformId").asString(""),
                r.path("revision").asLong(0),
                r.path("platformStatus").asString(""),
                r.path("onboarded").asBoolean(false),
                instant(r.path("purgedAt")),
                text(r.path("offboardingId")));
    JsonNode a = c.path("answer");
    JsonNode o = a.path("offboarding");
    PlatformOffboarding offboarding =
        o.isNull() || o.isMissingNode()
            ? null
            : new PlatformOffboarding(
                o.path("id").asString(), Instant.parse(o.path("announcedAt").asString()), Instant.parse(o.path("offboardDate").asString()), null);
    Instant entitled = instant(a.path("entitledAt"));
    PlatformState answer =
        new PlatformState(
            a.path("platformId").asString(""),
            new ClientId("acme"),
            a.path("status").asString(""),
            a.path("enabled").asBoolean(false),
            entitled == null ? Instant.EPOCH : entitled,
            offboarding,
            a.path("revision").asLong(0));
    Transitions.Decision d = Transitions.decide(row, answer, c.path("found").asBoolean(false), c.path("adopt").asBoolean(false));
    JsonNode e = c.path("expect");
    String to = text(e.path("to"));
    Transitions.Decision want =
        new Transitions.Decision(
            e.path("change").asBoolean(false),
            to == null ? null : ClientState.valueOf(to),
            text(e.path("event")),
            text(e.path("start")),
            e.path("export").asBoolean(false),
            e.path("timer").asBoolean(false),
            e.path("cleanup").asBoolean(false),
            e.path("fresh").asBoolean(false),
            text(e.path("failure")),
            e.path("refused").asBoolean(false),
            e.path("stale").asBoolean(false));
    assertThat(d).isEqualTo(want);
  }

  @TestFactory
  List<DynamicTest> gate() throws Exception {
    List<DynamicTest> out = new ArrayList<>();
    for (JsonNode c : read("gate.json").path("cases")) {
      out.add(DynamicTest.dynamicTest(c.path("name").asString(), () -> gate(c)));
    }
    return out;
  }

  private static void gate(JsonNode c) {
    ClientState state = ClientState.valueOf(c.path("state").asString());
    ClientRefusal e = ClientRegistry.httpVerdict(state, c.path("operator").asBoolean(false), c.path("openToHeld").asBoolean(false));
    JsonNode http = c.path("expect").path("http");
    int status = e == null ? 0 : e.status();
    String code = e == null ? "" : e.code();
    Duration retry = e == null ? null : e.retryAfter();
    assertThat(status).as("status").isEqualTo(http.path("status").asInt(0));
    assertThat(code).as("code").isEqualTo(http.path("code").asString(""));
    assertThat(retry == null ? 0 : retry.toSeconds()).as("Retry-After").isEqualTo(http.path("retryAfterSeconds").asLong(0));
    ClientRegistry.Verdict v = ClientRegistry.dispatchVerdict(state, Duration.ofMinutes(15));
    String outcome;
    long delay = 0;
    switch (v.admission()) {
      case Admission.Admit a -> outcome = "run";
      case Admission.Hold h -> {
        outcome = "defer";
        delay = h.delay().toSeconds();
      }
      case Admission.Drop d -> outcome = "ack";
      case Admission.Refuse r -> outcome = "reject";
    }
    JsonNode dispatch = c.path("expect").path("dispatch");
    assertThat(outcome).as("outcome").isEqualTo(dispatch.path("outcome").asString());
    assertThat(delay).as("delay").isEqualTo(dispatch.path("delaySeconds").asLong(0));
  }

  @Test
  void theMigrationIsGosByteForByte() throws Exception {
    Path go = Path.of("..", "..", "go", "clientlifecycle", "migrations");
    Path java = Path.of("src", "main", "resources", "db", "migration", "client-lifecycle");
    List<String> goFiles;
    try (var s = Files.list(go)) {
      goFiles = s.map(p -> p.getFileName().toString()).sorted().toList();
    }
    List<String> javaFiles;
    try (var s = Files.list(java)) {
      javaFiles = s.map(p -> p.getFileName().toString()).sorted().toList();
    }
    assertThat(javaFiles).isEqualTo(goFiles);
    for (String f : goFiles) {
      assertThat(Files.readAllBytes(java.resolve(f))).as(f).isEqualTo(Files.readAllBytes(go.resolve(f)));
    }
  }
}
