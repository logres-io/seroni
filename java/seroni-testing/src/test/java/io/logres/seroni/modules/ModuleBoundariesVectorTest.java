package io.logres.seroni.modules;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.conformance.JsonVectors;
import io.logres.seroni.modules.CompiledCode.Import;
import io.logres.seroni.modules.ModuleBoundaries.DeclarationException;
import io.logres.seroni.modules.ModuleBoundaries.Finding;
import io.logres.seroni.modules.ModuleBoundaries.Report;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.stream.Stream;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/** Every case of {@code conformance/modules/sql.json} and {@code rules.json}. */
class ModuleBoundariesVectorTest {

  @TempDir Path temp;

  @TestFactory
  Stream<DynamicTest> sqlUses() {
    JsonNode vectors = JsonVectors.read("modules/sql.json");
    Set<String> known = new LinkedHashSet<>(strings(vectors.get("known")));
    return vectors.get("uses").valueStream().map(c -> DynamicTest.dynamicTest(
        c.get("name").asString(),
        () -> {
          List<SqlTables.Use> got = SqlTables.uses(c.get("sql").asString(), known);
          JsonNode expect = c.get("expect");
          assertThat(got).hasSize(expect.size());
          for (int i = 0; i < expect.size(); i++) {
            JsonNode e = expect.get(i);
            assertThat(got.get(i).table()).isEqualTo(e.get("table").asString());
            assertThat(got.get(i).write()).isEqualTo(e.get("write").asBoolean());
            if (e.has("line")) {
              assertThat(got.get(i).line()).isEqualTo(e.get("line").asInt());
            }
          }
        }));
  }

  @TestFactory
  Stream<DynamicTest> sqlOwned() {
    return JsonVectors.read("modules/sql.json").get("owned").valueStream()
        .map(c -> DynamicTest.dynamicTest(
            c.get("name").asString(),
            () -> {
              Map<String, String> owned = new TreeMap<>();
              strings(c.get("migrations")).forEach(m -> SqlTables.migrate(m, "m", owned));
              assertThat(owned.keySet()).containsExactlyElementsOf(strings(c.get("expect")));
            }));
  }

  @TestFactory
  Stream<DynamicTest> rules() {
    List<JsonNode> cases =
        JsonVectors.read("modules/rules.json").get("cases").valueStream().toList();
    assertThat(cases).isNotEmpty();
    return Stream.iterate(0, i -> i < cases.size(), i -> i + 1)
        .map(i -> DynamicTest.dynamicTest(
            cases.get(i).get("name").asString(),
            () -> run(cases.get(i), temp.resolve("case" + i))));
  }

  private static void run(JsonNode c, Path dir) throws IOException {
    for (String unit : strings(c.get("units"))) {
      Files.createDirectories(dir.resolve(unit));
    }
    // JSON is YAML
    Files.writeString(dir.resolve("modules.yaml"), java(c.get("config").toString()));
    c.get("files").propertyStream().forEach(e -> write(
        dir.resolve(java(e.getKey())), e.getValue().asString()));
    List<String> baseline = c.has("baseline") ? strings(c.get("baseline")) : List.of();
    Set<Import> imports = new LinkedHashSet<>();
    c.get("imports").forEach(pair ->
        imports.add(new Import(pair.get(0).asString(), pair.get(1).asString())));
    CompiledCode code =
        new CompiledCode(new LinkedHashSet<>(strings(c.get("units"))), imports, List.of());

    JsonNode expect = c.get("expect");
    if (expect.has("error")) {
      assertThatThrownBy(() -> findings(dir, code)).isInstanceOf(DeclarationException.class);
      return;
    }
    Report report = ModuleBoundaries.compare(findings(dir, code), baseline);
    assertThat(report.newFindings()).extracting(f -> vector(f.key()))
        .containsExactlyElementsOf(strings(expect.get("new")));
    if (expect.has("fixed")) {
      assertThat(report.fixed()).containsExactlyElementsOf(strings(expect.get("fixed")));
    }
  }

  private static List<Finding> findings(Path dir, CompiledCode code) {
    return ModuleBoundaries.findings(Declaration.read(dir), code, List.of(dir), List.of(dir));
  }

  /** Java's migrations directories are below db/migration. */
  private static String java(String text) {
    return text.replaceAll("(^|/)migrations/", "$1db/migration/main/");
  }

  private static String vector(String text) {
    return text.replace("db/migration/main/", "migrations/");
  }

  private static void write(Path file, String text) {
    try {
      Files.createDirectories(file.getParent());
      Files.writeString(file, text);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  private static List<String> strings(JsonNode array) {
    List<String> out = new ArrayList<>();
    array.forEach(node -> out.add(node.asString()));
    return out;
  }
}
