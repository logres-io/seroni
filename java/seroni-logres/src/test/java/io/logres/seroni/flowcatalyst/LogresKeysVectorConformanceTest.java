package io.logres.seroni.flowcatalyst;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowable;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.Declaration;
import io.logres.seroni.config.Secret;
import io.logres.seroni.config.Setting;
import io.logres.seroni.config.SettingStatus;
import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.conformance.JsonVectors;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.LogCapture;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.Running;
import io.logres.seroni.core.StartupException;
import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * {@code conformance/config/logres-keys.json} (config-and-code contract sections 3.5 and 8a): the
 * settings of the integration module are {@code logres.*} with {@code flowcatalyst.*} as legacy
 * keys. The vector was written by hand from the contract text; this test only compares. Names a
 * source the way the vector does: a file by its name, the environment as {@code environment}.
 */
class LogresKeysVectorConformanceTest {

  private static final String FILE = "config/logres-keys.json";

  private static final Pattern WARNING =
      Pattern.compile(
          "configuration key '([^']+)' is a legacy spelling of '([^']+)' \\(declared by module '[^']*', read from (.*?)\\);");

  @TempDir Path dir;

  private static JsonNode vector() {
    return JsonVectors.mapper().readTree(Conformance.read(FILE));
  }

  /** The module's declared settings, in declaration order. */
  private static List<Declaration> moduleSettings() {
    App app = App.create("orders", AppOptions.builder().environment(Map.of()).build());
    FlowCatalyst.declare(app);
    return app.declarations().settings().stream().filter(d -> d.module().equals(FlowCatalyst.ID)).toList();
  }

  private static String typeWord(Setting<?> s) {
    if (s.isSecret()) {
      return "secret";
    }
    String described = s.type().describe();
    return switch (described) {
      case "a string" -> "string";
      case "a URI" -> "uri";
      case "true or false" -> "boolean";
      default -> described.startsWith("a duration") ? "duration" : "?" + described;
    };
  }

  private static String text(Object value) {
    return switch (value) {
      case Secret secret -> secret.reveal();
      case Duration duration -> Long.toString(duration.toNanos());
      case URI uri -> uri.toString();
      default -> String.valueOf(value);
    };
  }

  private static String defaultText(Setting<?> s) {
    return s.defaultValue() == null ? null : text(s.defaultValue());
  }

  @Test
  void theModulesSettingsAreExactlyTheVectorsKeys() {
    JsonNode doc = vector();
    List<String> want = new ArrayList<>();
    for (JsonNode k : doc.get("keys")) {
      want.add(
          String.join(
              "|",
              k.get("key").asString(),
              k.get("legacyKey").asString(),
              k.get("env").asString(),
              k.get("legacyEnv").asString(),
              k.get("type").asString(),
              k.has("default") ? k.get("default").asString() : "-",
              String.valueOf(k.get("secret").asBoolean())));
    }
    List<String> got = new ArrayList<>();
    for (Declaration d : moduleSettings()) {
      Setting<?> s = d.setting();
      assertThat(s.legacyKeys()).as("legacy keys of %s", s.key()).hasSize(1);
      assertThat(s.legacyEnvNames()).as("legacy environment names of %s", s.key()).hasSize(1);
      String def = defaultText(s);
      got.add(
          String.join(
              "|",
              s.key(),
              s.legacyKeys().getFirst(),
              s.envName(),
              s.legacyEnvNames().getFirst(),
              typeWord(s),
              def == null ? "-" : def,
              String.valueOf(s.isSecret())));
    }
    assertThat(got).as("the module declares what the vector lists, in its order").containsExactlyElementsOf(want);
    assertThat(doc.get("component").asString()).isEqualTo("logres");
    assertThat(doc.get("legacyComponent").asString()).isEqualTo("flowcatalyst");
    assertThat(doc.get("moduleId").asString()).isEqualTo(FlowCatalyst.ID);
    System.out.println("logres-keys.json: " + got.size() + " keys equal the module's declarations");
    assertThat(got).hasSize(24);
  }

  /** Writes flat dotted keys as nested YAML, one scalar each (a JSON string is a YAML double-quoted string). */
  private static void writeNested(Path file, JsonNode keys) throws IOException {
    Map<String, Object> tree = new LinkedHashMap<>();
    keys.properties()
        .forEach(
            e -> {
              String[] parts = e.getKey().split("\\.");
              Map<String, Object> m = tree;
              for (int i = 0; i < parts.length - 1; i++) {
                @SuppressWarnings("unchecked")
                Map<String, Object> next = (Map<String, Object>) m.computeIfAbsent(parts[i], k -> new LinkedHashMap<String, Object>());
                m = next;
              }
              m.put(parts[parts.length - 1], e.getValue().asString());
            });
    StringBuilder sb = new StringBuilder();
    emit(sb, tree, "");
    Files.writeString(file, sb.toString());
  }

  @SuppressWarnings("unchecked")
  private static void emit(StringBuilder sb, Map<String, Object> m, String indent) {
    for (Map.Entry<String, Object> e : m.entrySet()) {
      if (e.getValue() instanceof Map<?, ?> sub) {
        sb.append(indent).append(e.getKey()).append(":\n");
        emit(sb, (Map<String, Object>) sub, indent + "  ");
      } else {
        sb.append(indent)
            .append(e.getKey())
            .append(": ")
            .append(JsonVectors.mapper().writeValueAsString(e.getValue()))
            .append('\n');
      }
    }
  }

  private static String vectorSource(String source) {
    if (source.startsWith("environment variable ")) {
      return "environment";
    }
    return Path.of(source).getFileName().toString();
  }

  private static <T> Optional<T> find(Config config, Setting<T> setting) {
    return config.find(setting);
  }

  /** The outcome of one case: values by canonical key, unset keys, warnings, report texts or the problems. */
  private record Outcome(
      Map<String, String> values,
      List<String> unset,
      List<String> report,
      List<Problem> problems,
      List<String> logged) {}

  private Outcome run(JsonNode c, List<Declaration> settings) throws IOException {
    Path caseDir = Files.createTempDirectory(dir, "case");
    if (c.has("files")) {
      for (JsonNode f : c.get("files")) {
        writeNested(caseDir.resolve(f.get("name").asString()), f.get("keys"));
      }
    }
    Map<String, String> env = new HashMap<>();
    env.put("APP_ENV", "test");
    c.get("environment").properties().forEach(e -> env.put(e.getKey(), e.getValue().asString()));
    Map<String, String> values = new LinkedHashMap<>();
    List<String> unset = new ArrayList<>();
    List<String> report = new ArrayList<>();
    try (LogCapture log = LogCapture.start()) {
      App app = App.create("orders", AppOptions.builder().configDirectory(caseDir).environment(env).build());
      FlowCatalyst.declare(app);
      List<Problem> problems = List.of();
      Throwable failure =
          catchThrowable(
              () -> {
                try (Running<?> running =
                    app.start(
                        b -> {
                          for (Declaration d : settings) {
                            Optional<?> v = find(b.config(), d.setting());
                            if (v.isPresent()) {
                              values.put(d.setting().key(), text(v.get()));
                            } else {
                              unset.add(d.setting().key());
                            }
                          }
                          for (SettingStatus st : b.config().statuses()) {
                            report.add(st.key() + " " + st.source() + " " + st.value());
                            if (st.secret() && st.value() != null) {
                              report.add("UNMASKED " + st.key());
                            }
                          }
                          return null;
                        })) {
                  // started; closed by the try
                }
              });
      if (failure != null) {
        assertThat(failure).as("start-up failed with something other than problems").isInstanceOf(StartupException.class);
        problems = ((StartupException) failure).problems();
      }
      return new Outcome(values, unset, report, problems, List.of(log.text().split("\n")));
    }
  }

  private static List<String> warnings(Outcome o) {
    List<String> out = new ArrayList<>();
    for (String line : o.logged()) {
      if (!line.contains("WARN")) {
        continue;
      }
      Matcher m = WARNING.matcher(line);
      if (m.find()) {
        out.add(m.group(1) + "|" + m.group(2) + "|" + vectorSource(m.group(3)));
      }
    }
    return out;
  }

  private String check(JsonNode c, List<Declaration> settings) throws IOException {
    Outcome o = run(c, settings);
    JsonNode expect = c.get("expect");
    if (expect.has("problems")) {
      JsonNode want = expect.get("problems");
      if (o.problems().size() != want.size()) {
        return "got " + o.problems().size() + " problems, want " + want.size() + ": " + o.problems();
      }
      for (JsonNode w : want) {
        List<String> keys = new ArrayList<>();
        w.get("keys").forEach(k -> keys.add(k.asString()));
        boolean found = false;
        for (Problem p : o.problems()) {
          String message = String.valueOf(p.message());
          if (keys.getFirst().equals(p.key()) && keys.subList(1, keys.size()).stream().allMatch(message::contains)) {
            found = true;
          }
        }
        if (!found) {
          return "no problem names " + keys + ": " + o.problems();
        }
      }
      if (!warnings(o).isEmpty()) {
        return "a start-up that fails wrote warnings: " + warnings(o);
      }
      return null;
    }
    if (!o.problems().isEmpty()) {
      return "start-up failed: " + o.problems();
    }
    List<String> errors = new ArrayList<>();
    if (expect.has("values")) {
      expect.get("values").properties().forEach(e -> {
        if (!e.getValue().asString().equals(o.values().get(e.getKey()))) {
          errors.add(e.getKey() + " = " + o.values().get(e.getKey()) + ", want " + e.getValue().asString());
        }
      });
    }
    if (expect.has("unset")) {
      for (JsonNode k : expect.get("unset")) {
        if (!o.unset().contains(k.asString())) {
          errors.add(k.asString() + " has a value: " + o.values().get(k.asString()));
        }
      }
    }
    List<String> want = new ArrayList<>();
    for (JsonNode w : expect.get("warnings")) {
      want.add(w.get("legacyKey").asString() + "|" + w.get("key").asString() + "|" + w.get("source").asString());
    }
    if (!warnings(o).equals(want)) {
      errors.add("warnings " + warnings(o) + ", want " + want);
    }
    if (expect.has("secrets")) {
      for (JsonNode k : expect.get("secrets")) {
        String secret = o.values().get(k.asString());
        if (o.report().contains("UNMASKED " + k.asString())) {
          errors.add(k.asString() + " is not masked in the settings report");
        }
        if (secret == null) {
          errors.add(k.asString() + " has no value to check");
          continue;
        }
        for (String text : o.report()) {
          if (text.contains(secret)) {
            errors.add("the value of " + k.asString() + " is in the settings report");
          }
        }
        for (String text : o.logged()) {
          if (text.contains(secret)) {
            errors.add("the value of " + k.asString() + " is in the log: " + text);
          }
        }
      }
    }
    return errors.isEmpty() ? null : String.join("; ", errors);
  }

  @Test
  void theLegacyKeysResolveAsTheVectorSays() throws IOException {
    JsonNode doc = vector();
    assertThat(doc.get("description").asString()).isNotEmpty();
    assertThat(doc.get("howToRun").asString()).isNotEmpty();
    List<Declaration> settings = moduleSettings();
    JsonNode cases = doc.get("cases");
    assertThat(cases.size()).as("the vector has cases").isEqualTo(23);
    List<String> failures = new ArrayList<>();
    int passed = 0;
    for (JsonNode c : cases) {
      String problem;
      try {
        problem = check(c, settings);
      } catch (RuntimeException | AssertionError e) {
        problem = "threw " + e;
      }
      if (problem == null) {
        passed++;
      } else {
        failures.add(c.get("name").asString() + ": " + problem);
      }
    }
    System.out.println("logres-keys.json: " + passed + " passed, " + failures.size() + " failed of " + cases.size() + " cases");
    assertThat(failures).as("cases that failed").isEmpty();
    assertThat(passed).as("every case ran").isEqualTo(cases.size());
  }
}
