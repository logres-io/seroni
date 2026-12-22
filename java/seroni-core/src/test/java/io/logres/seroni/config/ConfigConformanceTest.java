package io.logres.seroni.config;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.conformance.JsonVectors;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;

/**
 * Runs {@code conformance/config/config.json} (the config contract as amended by the env-files
 * contract): environment names, value parsing and whole scenarios. The vector is fixed by the
 * contract; this test only compares.
 */
class ConfigConformanceTest {

  private static final String FILE = "config/config.json";

  /** The enum the vectors' {@code enum} type stands for. */
  enum Mode {
    FAST,
    SLOW_START
  }

  @TempDir Path tmp;

  @Test
  void envNames() {
    for (JsonNode c : JsonVectors.read(FILE).get("envNames")) {
      assertThat(Setting.string(c.get("key").asString()).envName())
          .as(c.get("key").asString())
          .isEqualTo(c.get("env").asString());
    }
  }

  @Test
  void values() {
    for (JsonNode row : JsonVectors.read(FILE).get("values")) {
      SettingType<?> type = type(row.get("type").asString());
      String text = row.get("text").asString();
      String as = row.get("type").asString() + " '" + text + "'";
      if (row.has("error")) {
        assertThatThrownBy(() -> type.parse(text))
            .as(as)
            .isInstanceOfSatisfying(
                ValueFormatException.class,
                e -> assertThat(e.getMessage()).isEqualTo(row.get("error").asString()));
      } else {
        try {
          assertThat(normalise(type.parse(text))).as(as).isEqualTo(row.get("value"));
        } catch (ValueFormatException e) {
          throw new AssertionError(as + ": " + e.getMessage(), e);
        }
      }
    }
  }

  @Test
  void scenarios() throws IOException {
    int n = 0;
    for (JsonNode row : JsonVectors.read(FILE).get("scenarios")) {
      String name = row.get("name").asString();
      Path dir = tmp.resolve("s" + n++);
      Files.createDirectories(dir);
      if (row.has("files")) {
        for (Map.Entry<String, JsonNode> f : row.get("files").properties()) {
          Path file = dir.resolve(f.getKey());
          Files.createDirectories(file.getParent());
          Files.writeString(file, f.getValue().asString());
        }
      }
      Map<String, String> env = new LinkedHashMap<>();
      if (row.has("env")) {
        for (Map.Entry<String, JsonNode> e : row.get("env").properties()) {
          env.put(e.getKey(), e.getValue().asString());
        }
      }
      Map<String, String> defaults = new LinkedHashMap<>();
      if (row.has("defaults")) {
        for (Map.Entry<String, JsonNode> e : row.get("defaults").properties()) {
          defaults.put(e.getKey(), e.getValue().asString());
        }
      }
      List<Declaration> declarations = new ArrayList<>();
      for (JsonNode d : row.get("declarations")) {
        declarations.add(new Declaration(d.get("module").asString(), setting(d)));
      }
      Config.Loaded loaded = Config.load(dir, env, defaults, declarations, rules(row.get("rules")));
      if (row.has("problems")) {
        assertThat(loaded).as(name).isInstanceOf(Config.Failed.class);
        List<String> got = new ArrayList<>();
        for (ConfigProblem p : ((Config.Failed) loaded).problems()) {
          got.add(p.toString().replace(dir + "/", ""));
        }
        List<String> want = new ArrayList<>();
        for (JsonNode p : row.get("problems")) {
          want.add(p.asString());
        }
        assertThat(got).as(name).isEqualTo(want);
        continue;
      }
      assertThat(loaded)
          .as(name + ": " + (loaded instanceof Config.Failed f ? f.problems() : ""))
          .isInstanceOf(Config.Ok.class);
      Config config = ((Config.Ok) loaded).config();
      if (row.has("warnings")) {
        List<String> want = new ArrayList<>();
        for (JsonNode w : row.get("warnings")) {
          want.add(w.asString());
        }
        List<String> got = config.warnings().stream().map(w -> w.replace(dir + "/", "")).toList();
        assertThat(got).as(name + ": warnings").isEqualTo(want);
      }
      JsonNode values = row.get("values");
      assertThat(values.size()).as(name + ": one expected value per declaration").isEqualTo(declarations.size());
      for (Declaration d : declarations) {
        assertThat(find(config, d.setting()))
            .as(name + ": " + d.setting().key())
            .isEqualTo(values.get(d.setting().key()));
      }
    }
  }

  private static KeyRules rules(@org.jspecify.annotations.Nullable JsonNode node) {
    if (node == null) {
      return KeyRules.none();
    }
    List<RemovedKey> removed = new ArrayList<>();
    if (node.has("removed")) {
      for (JsonNode r : node.get("removed")) {
        removed.add(new RemovedKey(r.get("pattern").asString(), r.get("module").asString(), r.get("movedTo").asString()));
      }
    }
    return new KeyRules(removed, claims(node.get("claims")), claims(node.get("legacyClaims")));
  }

  private static List<ComponentClaim> claims(@org.jspecify.annotations.Nullable JsonNode node) {
    List<ComponentClaim> out = new ArrayList<>();
    if (node != null) {
      for (JsonNode c : node) {
        out.add(new ComponentClaim(c.get("module").asString(), c.get("component").asString()));
      }
    }
    return out;
  }

  private static SettingType<?> type(String name) {
    return switch (name) {
      case "string" -> SettingType.STRING;
      case "integer" -> SettingType.INTEGER;
      case "long" -> SettingType.LONG;
      case "boolean" -> SettingType.BOOLEAN;
      case "duration" -> SettingType.DURATION;
      case "stringList" -> SettingType.STRING_LIST;
      case "secret" -> SettingType.SECRET;
      case "enum" -> new SettingType.EnumType<>(List.of(Mode.values()));
      default -> throw new IllegalArgumentException("unknown type in vector: " + name);
    };
  }

  private static Setting<?> setting(JsonNode d) {
    String key = d.get("key").asString();
    Setting<?> s =
        switch (d.get("type").asString()) {
          case "string" -> withDefault(Setting.string(key), d.has("default") ? d.get("default").asString() : null);
          case "integer" -> withDefault(Setting.integer(key), d.has("default") ? d.get("default").asInt() : null);
          case "long" -> withDefault(Setting.longValue(key), d.has("default") ? d.get("default").asLong() : null);
          case "boolean" -> withDefault(Setting.bool(key), d.has("default") ? d.get("default").asBoolean() : null);
          case "duration" ->
              withDefault(
                  Setting.duration(key),
                  d.has("defaultMillis") ? Duration.ofMillis(d.get("defaultMillis").asLong()) : null);
          case "stringList" -> {
            List<String> def = null;
            if (d.has("default")) {
              def = new ArrayList<>();
              for (JsonNode item : d.get("default")) {
                def.add(item.asString());
              }
            }
            yield withDefault(Setting.stringList(key), def);
          }
          case "secret" -> Setting.secret(key);
          case "enum" ->
              withDefault(
                  Setting.enumOf(key, List.of(Mode.values())),
                  d.has("default") ? Mode.valueOf(d.get("default").asString()) : null);
          default -> throw new IllegalArgumentException("unknown type in vector: " + d);
        };
    if (d.has("legacyKeys")) {
      for (JsonNode lk : d.get("legacyKeys")) {
        s = withLegacy(s, lk.asString());
      }
    }
    return d.has("required") && d.get("required").asBoolean() ? s.asRequired() : s;
  }

  private static <T> Setting<T> withLegacy(Setting<T> s, String legacyKey) {
    return s.withLegacyKey(legacyKey);
  }

  private static <T> Setting<T> withDefault(Setting<T> s, @org.jspecify.annotations.Nullable T value) {
    return value == null ? s : s.withDefault(value);
  }

  private static <T> JsonNode find(Config config, Setting<T> s) {
    return config.find(s).map(ConfigConformanceTest::normalise).orElse(JsonVectors.mapper().nullNode());
  }

  private static JsonNode normalise(Object v) {
    var m = JsonVectors.mapper();
    return switch (v) {
      case Integer i -> m.getNodeFactory().numberNode(i);
      case Long l -> m.getNodeFactory().numberNode(l);
      case Boolean b -> m.getNodeFactory().booleanNode(b);
      case Duration d ->
          m.getNodeFactory()
              .stringNode(
                  java.math.BigInteger.valueOf(d.getSeconds())
                      .multiply(java.math.BigInteger.valueOf(1_000_000_000L))
                      .add(java.math.BigInteger.valueOf(d.getNano()))
                      .toString());
      case Secret s -> m.getNodeFactory().stringNode(s.reveal());
      case Enum<?> e -> m.getNodeFactory().stringNode(e.name());
      case List<?> list -> {
        ArrayNode a = m.createArrayNode();
        for (Object item : list) {
          a.add(String.valueOf(item));
        }
        yield a;
      }
      default -> m.getNodeFactory().stringNode(String.valueOf(v));
    };
  }
}
