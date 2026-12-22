package io.logres.seroni.core;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.config.Setting;
import io.logres.seroni.conformance.Conformance;
import java.io.ByteArrayOutputStream;
import java.io.PrintStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/**
 * {@code config-schema --env} against {@code conformance/commands/config-schema-env.txt} (env-files
 * contract, section 9). The vector is written for the Go build, so what is language-specific is
 * left out of the comparison: settings that only Go declares ({@code app.log.*}), the spelling of
 * an enum's members (Java's are upper case), a default finer than a millisecond and the wording
 * of two descriptions.
 */
class ConfigSchemaEnvTest {

  private static String run() {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    App app =
        App.create(
            "demo",
            AppOptions.builder()
                .environment(Map.of())
                .output(new PrintStream(out, true, StandardCharsets.UTF_8))
                .build());
    Declarer m = app.module("svc");
    m.declare(Setting.string("svc.name").asRequired());
    m.declare(Setting.secret("svc.token").describedAs("A token."));
    m.declare(Setting.duration("svc.wait").withDefault(Duration.ofMinutes(90).plusMillis(1500)).describedAs("How long."));
    m.declare(Setting.duration("svc.short").withDefault(Duration.ofNanos(1_500_000)).describedAs("A short wait."));
    m.declare(Setting.stringList("svc.tags").withDefault(List.of("a", "b")).describedAs("Tags."));
    m.declare(Setting.longValue("svc.size").withDefault(5_242_880L).describedAs("Size."));
    m.declare(Setting.bool("svc.on").withDefault(true).describedAs("On <now> & then."));
    m.declare(Setting.string("svc.empty").withDefault("").describedAs("Empty."));
    m.declare(Setting.uri("svc.url").describedAs("Where."));
    app.launch(new String[] {"config-schema", "--env"}, b -> null);
    return out.toString(StandardCharsets.UTF_8);
  }

  /** The header and each setting's block, by variable name. */
  private static Map<String, String> blocks(String text) {
    Map<String, String> out = new LinkedHashMap<>();
    List<String> parts = new ArrayList<>(List.of(text.split("\n\n")));
    out.put("", parts.remove(0));
    for (String block : parts) {
      String last = block.stripTrailing().lines().reduce((a, b) -> b).orElseThrow();
      out.put(last.substring(2, last.indexOf('=')), block.stripTrailing());
    }
    return out;
  }

  @Test
  void writesTheCommentedEnvExampleOfTheSharedVector() {
    Map<String, String> want = blocks(Conformance.read("commands/config-schema-env.txt"));
    Map<String, String> got = blocks(run());
    assertThat(got.get("")).isEqualTo(want.get(""));
    assertThat(got.keySet()).contains("SVC_NAME", "SVC_TOKEN", "APP_SHUTDOWN_DRAIN", "TRACING_EXPORTER");
    for (Map.Entry<String, String> e : got.entrySet()) {
      if (e.getKey().equals("TRACING_OTLP_ENDPOINT") || e.getKey().equals("TRACING_SLOW_THRESHOLD")) {
        continue; // worded differently in Java (no OTEL_* fallbacks named; "0s", as a bare 0 is no duration)
      }
      if (e.getKey().equals("SVC_SHORT")) {
        assertThat(e.getValue()).contains("# Type: a duration").contains("Default: PT0.0015S.");
        continue;
      }
      assertThat(e.getValue().toLowerCase(java.util.Locale.ROOT))
          .as(e.getKey())
          .isEqualTo(want.get(e.getKey()).toLowerCase(java.util.Locale.ROOT));
    }
    assertThat(want.keySet()).containsAll(got.keySet());
  }

  @Test
  void aSecretIsLeftEmptyAndAValueThatNeedsQuotesIsQuoted() {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    App app =
        App.create(
            "demo",
            AppOptions.builder()
                .environment(Map.of())
                .output(new PrintStream(out, true, StandardCharsets.UTF_8))
                .build());
    Declarer m = app.module("svc");
    m.declare(Setting.string("svc.colour").withDefault("#fff"));
    m.declare(Setting.string("svc.pad").withDefault(" x "));
    m.declare(Setting.uri("svc.u").withDefault(URI.create("http://x/y")));
    m.declare(Setting.string("svc.old").withLegacyKey("legacy.old"));
    app.launch(new String[] {"config-schema", "--env"}, b -> null);
    String text = out.toString(StandardCharsets.UTF_8);
    assertThat(text)
        .contains("# SVC_COLOUR=\"#fff\"\n")
        .contains("# SVC_PAD=\" x \"\n")
        .contains("# SVC_U=http://x/y\n")
        .contains("# Also read as: LEGACY_OLD.\n# SVC_OLD=\n");
  }
}
