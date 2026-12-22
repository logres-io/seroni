package io.logres.seroni.modules;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.modules.ModuleBoundaries.Finding;
import io.logres.seroni.modules.ModuleBoundaries.Report;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;
import javax.tools.ToolProvider;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** The check over classes the compiler really made. */
class ModuleBoundariesCompiledTest {

  @TempDir Path app;

  @BeforeEach
  void application() {
    write("modules.yaml", """
        version: 1
        modules:
          orders:
            paths: [app/orders, db/migration/orders]
          transport:
            paths: [app/transport, db/migration/transport]
        """);
    write("src/main/resources/db/migration/orders/V1__orders.sql", "CREATE TABLE orders (id text);");
    write("src/main/resources/db/migration/transport/V1__trips.sql", "CREATE TABLE trips (id text);");
    write("src/main/java/app/orders/Order.java", """
        package app.orders;
        public record Order(String id) {
          public static final String TABLE_NAME = "orders";
        }
        """);
    write("src/main/java/app/orders/Marker.java", """
        package app.orders;
        public @interface Marker {}
        """);
  }

  @Test
  void anUndeclaredImportIsFoundWhereverTheTypeIsNamed() {
    // each names a type of orders in one way only
    for (String body : List.of(
        "app.orders.Order last;",
        "java.util.List<app.orders.Order> all;",
        "void take(app.orders.Order[] orders) {}",
        "record Held(java.util.Optional<app.orders.Order> order) {}",
        "@app.orders.Marker void marked() {}",
        "Object make() { return new app.orders.Order(\"1\"); }")) {
      write("src/main/java/app/transport/Trips.java",
          "package app.transport; public class Trips { " + body + " }");
      compile("src/main/java", "target/classes");

      assertThat(keys(ModuleBoundaries.check(app)))
          .as(body)
          .containsExactly("import app/transport -> app/orders");
    }
  }

  @Test
  void aStringOrAnAnnotationThatWritesAnotherModulesTableIsFound() {
    write("src/main/java/app/transport/Query.java", """
        package app.transport;
        public @interface Query { String[] value(); }
        """);
    write("src/main/java/app/transport/Trips.java", """
        package app.transport;
        public class Trips {
          static final String UNUSED = "DELETE FROM orders WHERE id = ?";

          String read(String where) {
            return \"""
                SELECT id
                  FROM orders
                 WHERE \""" + where;
          }

          @Query("UPDATE orders SET id = ?")
          void rename() {}
        }
        """);
    compile("src/main/java", "target/classes");

    Report report = ModuleBoundaries.check(app);

    assertThat(keys(report))
        .containsExactly(
            "read app/transport/Trips.java -> orders", "write app/transport/Trips.java -> orders");
    assertThat(report.message()).contains("app/transport/Trips.java:");
  }

  @Test
  void generatedClassesAndTestClassesAreNotReadForSql() {
    write("src/main/java-generated/app/transport/TripsSql.java", """
        package app.transport;
        public class TripsSql {
          public static final String DELETE = "DELETE FROM orders WHERE id = ?";
        }
        """);
    write("src/test/java/app/transport/TripsTest.java", """
        package app.transport;
        public class TripsTest {
          app.orders.Order order;
          String sql = "DELETE FROM orders WHERE id = ?";
        }
        """);
    compile("src/main/java", "target/classes");
    compile("src/main/java-generated", "target/classes");
    compile("src/test/java", "target/test-classes");

    assertThat(ModuleBoundaries.check(app).newFindings()).isEmpty();
  }

  @Test
  void theBaselineOnlyShrinksUnlessNewFindingsAreAcceptedByName() {
    write("src/main/java/app/transport/Trips.java", """
        package app.transport;
        public class Trips {
          app.orders.Order last;
        }
        """);
    compile("src/main/java", "target/classes");
    Path baseline = app.resolve("modules.baseline");

    assertThatThrownBy(() -> ModuleBoundaries.verify(app))
        .isInstanceOf(AssertionError.class)
        .hasMessageContaining("app/transport uses app/orders");
    assertThat(ModuleBoundaries.updateBaseline(app, false).holds()).isFalse();
    assertThat(baseline).doesNotExist();

    assertThat(ModuleBoundaries.updateBaseline(app, true).holds()).isTrue();
    assertThat(baseline).content().contains("import app/transport -> app/orders");
    ModuleBoundaries.verify(app);

    write("src/main/java/app/transport/Trips.java",
        "package app.transport; public class Trips {}");
    compile("src/main/java", "target/classes");
    assertThatThrownBy(() -> ModuleBoundaries.verify(app)).hasMessageContaining("is fixed");
    assertThat(ModuleBoundaries.updateBaseline(app, false).holds()).isTrue();
    assertThat(baseline).doesNotExist();
  }

  @Test
  void anApplicationThatIsNotCompiledDoesNotPass() {
    assertThatThrownBy(() -> ModuleBoundaries.check(app))
        .isInstanceOf(IllegalStateException.class)
        .hasMessageContaining("compile the application first");
  }

  private static List<String> keys(Report report) {
    return report.newFindings().stream().map(Finding::key).toList();
  }

  private void compile(String sources, String into) {
    List<String> arguments = new ArrayList<>(List.of(
        "-g", "-proc:none", "-d", app.resolve(into).toString(),
        "-cp", app.resolve("target/classes").toString()));
    try (Stream<Path> files = Files.walk(app.resolve(sources))) {
      files.filter(f -> f.toString().endsWith(".java")).forEach(f -> arguments.add(f.toString()));
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
    var compiler = ToolProvider.getSystemJavaCompiler();
    assertThat(compiler.run(null, null, null, arguments.toArray(String[]::new))).isZero();
  }

  private void write(String file, String text) {
    try {
      Path path = app.resolve(file);
      Files.createDirectories(path.getParent());
      Files.writeString(path, text);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }
}
