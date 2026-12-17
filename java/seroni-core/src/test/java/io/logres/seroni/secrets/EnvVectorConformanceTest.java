package io.logres.seroni.secrets;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.fail;

import io.logres.seroni.config.EnvironmentVariables;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.conformance.JsonVectors;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/**
 * Compares the env driver with {@code conformance/secrets/env.json} (secrets contract, section 4):
 * the prefix rule, the variable name and the lookup. The vector is not written by Java: there is no
 * update mode. A section that is empty, or an {@code expect} of a shape this runner does not know,
 * fails the test.
 *
 * <p>{@code invalidName} is "an error somewhere on the way": Java raises it when the reference is
 * built ({@link SecretRef#of}), before any store is asked.
 */
class EnvVectorConformanceTest {

  private static JsonNode vector() {
    JsonNode doc = JsonVectors.mapper().readTree(Conformance.read("secrets/env.json"));
    assertThat(doc.path("description").asString("")).isNotEmpty();
    assertThat(doc.path("howToRun").asString("")).isNotEmpty();
    return doc;
  }

  private static JsonNode section(String name) {
    JsonNode cases = vector().path(name);
    assertThat(cases.isArray() && cases.size() > 0).as("section %s is not empty", name).isTrue();
    return cases;
  }

  /** The one key of an expect, which must be one of the allowed shapes, with its value checked. */
  private static String shape(String caseName, JsonNode expect, Set<String> allowed) {
    assertThat(expect.isObject() && expect.size() == 1)
        .as("%s: expect must be an object with exactly one key: %s", caseName, expect)
        .isTrue();
    Map.Entry<String, JsonNode> entry = expect.properties().iterator().next();
    String key = entry.getKey();
    assertThat(allowed).as("%s: unknown expect shape '%s'", caseName, key).contains(key);
    switch (key) {
      case "valid" -> assertThat(entry.getValue().isBoolean()).as("%s: valid is a boolean", caseName).isTrue();
      case "refused", "invalidName", "notFound" ->
          assertThat(entry.getValue().isBoolean() && entry.getValue().asBoolean())
              .as("%s: %s is true", caseName, key)
              .isTrue();
      case "variable", "found" -> assertThat(entry.getValue().isString()).as("%s: %s is a string", caseName, key).isTrue();
      default -> fail("%s: unhandled shape %s", caseName, key);
    }
    return key;
  }

  /** What a lookup came to, in the vector's vocabulary. */
  private record Outcome(String kind, String value) {}

  private static Outcome lookup(String prefix, Map<String, String> environment, String client, String secret) {
    SecretRef ref;
    try {
      ref = SecretRef.of(secret);
    } catch (IllegalArgumentException e) {
      return new Outcome("invalidName", "");
    }
    EnvSecretStore store = new EnvSecretStore("env", prefix, EnvironmentVariables.of(environment));
    SecretResult result;
    try {
      result = store.find(new ClientId(client), ref.name());
    } catch (IllegalArgumentException e) {
      return new Outcome("invalidName", "");
    }
    return switch (result) {
      case SecretResult.Found f -> new Outcome("found", f.secret().reveal());
      case SecretResult.NotFound n -> new Outcome("notFound", "");
      case SecretResult.Refused r -> new Outcome("refused", "");
      default -> fail("unknown result %s", result);
    };
  }

  @Test
  void prefixes() {
    for (JsonNode c : section("prefixes")) {
      String name = c.path("name").asString();
      String key = shape(name, c.path("expect"), Set.of("valid"));
      assertThat(key).isEqualTo("valid");
      boolean valid = c.path("expect").path("valid").asBoolean();
      boolean built;
      try {
        SecretStores.env(c.path("prefix").asString());
        built = true;
      } catch (IllegalArgumentException e) {
        built = false;
      }
      assertThat(built).as("%s: prefix '%s'", name, c.path("prefix").asString()).isEqualTo(valid);
    }
  }

  @Test
  void variables() {
    for (JsonNode c : section("variables")) {
      String name = c.path("name").asString();
      String prefix = c.path("prefix").asString();
      String client = c.path("client").asString();
      String secret = c.path("secret").asString();
      String key = shape(name, c.path("expect"), Set.of("variable", "refused", "invalidName"));
      if (key.equals("variable")) {
        String variable = c.path("expect").path("variable").asString();
        Outcome got = lookup(prefix, Map.of(variable, "x"), client, secret);
        assertThat(got.kind()).as("%s: with only %s set", name, variable).isEqualTo("found");
      } else {
        String lossy = prefix + lossy(client) + "__" + lossy(secret);
        Outcome got = lookup(prefix, Map.of(lossy, "x"), client, secret);
        assertThat(got.kind()).as(name).isEqualTo(key);
      }
    }
  }

  @Test
  void finds() {
    for (JsonNode c : section("finds")) {
      String name = c.path("name").asString();
      String key = shape(name, c.path("expect"), Set.of("found", "notFound", "refused", "invalidName"));
      Map<String, String> environment = new HashMap<>();
      c.path("environment").properties().forEach(e -> environment.put(e.getKey(), e.getValue().asString()));
      Outcome got =
          lookup(
              c.path("prefix").asString(),
              environment,
              c.path("client").asString(),
              c.path("secret").asString());
      assertThat(got.kind()).as("%s (value '%s')", name, got.value()).isEqualTo(key);
      if (key.equals("found")) {
        assertThat(got.value()).as(name).isEqualTo(c.path("expect").path("found").asString());
      }
    }
  }

  private static String lossy(String s) {
    return s.toUpperCase(Locale.ROOT).replace('-', '_');
  }

  @Test
  void sectionNamesAreTheKnownOnes() {
    List<String> names = vector().propertyNames().stream().toList();
    assertThat(names).contains("prefixes", "variables", "finds");
  }
}
