package io.logres.seroni.sql.processor;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.core.App;
import io.logres.seroni.core.AppOptions;
import io.logres.seroni.core.Running;
import io.logres.seroni.database.Databases;
import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.database.sql.SqlSchemaCheck;
import io.logres.seroni.database.sql.SqlStatement;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanData;
import io.logres.seroni.trace.TraceRig;
import io.logres.seroni.usecase.Tx;
import java.io.IOException;
import java.io.StringWriter;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.math.BigDecimal;
import java.net.URI;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import javax.sql.DataSource;
import javax.tools.Diagnostic;
import javax.tools.DiagnosticCollector;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileObject;
import javax.tools.SimpleJavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.ToolProvider;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Compile-time validation, code generation, runtime execution, and PG 18 schema-check tests. */
class SqlQueriesProcessorTest {

  static PostgresFixture pg;

  @TempDir Path dir;

  @BeforeAll
  static void startPostgres() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stopPostgres() {
    pg.close();
  }

  @BeforeEach
  void resetDb() {
    pg.reset();
    pg.execute(
        """
        CREATE TABLE items (
          id         VARCHAR(32) PRIMARY KEY,
          client_id  TEXT        NOT NULL,
          status     TEXT        NOT NULL,
          amount     NUMERIC(10, 2) NOT NULL,
          note       TEXT,
          token      UUID        NOT NULL,
          created_at TIMESTAMPTZ NOT NULL
        );
        """);
  }

  // ---- valid compilation + live PostgreSQL 18 execution + schema check -----------------------

  @Test
  @SuppressWarnings("unchecked")
  void validSqlQueriesCompilesExecutesAndVerifiesAgainstPostgres18() throws Exception {
    Path outDir = dir.resolve("classes");
    Files.createDirectories(outDir.resolve("sql"));
    // Pure .sql resource file with ZERO -- param: / -- column: comment DSL
    Files.writeString(
        outDir.resolve("sql/find_by_ids.sql"),
        """
        -- Pure SQL resource file: ignore :commented_param and 'literal :ignored'
        SELECT id, client_id, status, amount, note, token, created_at
          FROM items
         WHERE id IN (:ids)
           AND client_id = :client_id
         ORDER BY id;
        """,
        StandardCharsets.UTF_8);

    CompileResult result =
        compile(
            outDir,
            Map.of(
                "demo.ItemId",
                """
                package demo;
                public record ItemId(String value) {}
                """,
                "demo.ItemStatus",
                """
                package demo;
                public enum ItemStatus { OPEN, CLOSED }
                """,
                "demo.ItemRow",
                """
                package demo;
                import io.logres.seroni.context.ClientId;
                import java.math.BigDecimal;
                import java.time.Instant;
                import java.util.UUID;
                import org.jspecify.annotations.Nullable;
                public record ItemRow(
                    ItemId id,
                    ClientId clientId,
                    ItemStatus status,
                    BigDecimal amount,
                    @Nullable String note,
                    UUID token,
                    Instant createdAt) {}
                """,
                "demo.ItemSql",
                """
                package demo;
                import io.logres.seroni.context.ClientId;
                import io.logres.seroni.database.sql.Sql;
                import io.logres.seroni.database.sql.SqlFile;
                import io.logres.seroni.database.sql.SqlQueries;
                import io.logres.seroni.usecase.Tx;
                import java.math.BigDecimal;
                import java.sql.Connection;
                import java.sql.SQLException;
                import java.time.Instant;
                import java.util.List;
                import java.util.Optional;
                import java.util.UUID;
                import org.jspecify.annotations.Nullable;

                @SqlQueries
                public interface ItemSql {

                  @Sql(\"""
                      INSERT INTO items (id, client_id, status, amount, note, token, created_at)
                      VALUES (:id, :clientId, :status, :amount, :note, :token, :createdAt)
                      \""")
                  int insert(
                      Tx tx,
                      ItemId id,
                      ClientId clientId,
                      ItemStatus status,
                      BigDecimal amount,
                      @Nullable String note,
                      UUID token,
                      Instant createdAt) throws SQLException;

                  @Sql(\"""
                      SELECT id, client_id, status, amount, note, token, created_at
                        FROM items
                       WHERE id = :id AND client_id = :clientId
                      \""")
                  Optional<ItemRow> findById(Connection conn, ItemId id, ClientId clientId)
                      throws SQLException;

                  @SqlFile("sql/find_by_ids.sql")
                  List<ItemRow> findByIds(Connection conn, List<ItemId> ids, ClientId clientId)
                      throws SQLException;

                  @Sql("SELECT count(*)::bigint FROM items WHERE client_id = :clientId")
                  long countForClient(Connection conn, ClientId clientId);

                  @Sql("SELECT note FROM items WHERE id = :id")
                  @Nullable String noteOf(Connection conn, ItemId id);

                  @Sql("DELETE FROM items WHERE id = :id")
                  void deleteById(Tx tx, ItemId id);
                }
                """));

    assertThat(result.success()).as(result.diagnosticsText()).isTrue();

    try (URLClassLoader loader =
            new URLClassLoader(
                new URL[] {outDir.toUri().toURL()}, SqlQueriesProcessorTest.class.getClassLoader());
        Connection conn = DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password())) {

      Class<?> implClass = loader.loadClass("demo.ItemSqlImpl");
      Object instance = implClass.getField("INSTANCE").get(null);
      List<SqlStatement> queries = (List<SqlStatement>) implClass.getField("QUERIES").get(null);

      // 1. Real PG 18 PREPARE verification of all 6 generated queries (including IN (?))
      assertThat(queries).hasSize(6);
      SqlSchemaCheck.verify(conn, queries);

      // 2. Live execution
      Object id1 = loader.loadClass("demo.ItemId").getConstructor(String.class).newInstance("itm_1");
      Object id2 = loader.loadClass("demo.ItemId").getConstructor(String.class).newInstance("itm_2");
      Object id3 = loader.loadClass("demo.ItemId").getConstructor(String.class).newInstance("itm_3");
      @SuppressWarnings("rawtypes")
      Class<Enum> statusEnum = (Class<Enum>) loader.loadClass("demo.ItemStatus");
      Object open = Enum.valueOf(statusEnum, "OPEN");
      Object closed = Enum.valueOf(statusEnum, "CLOSED");
      ClientId acme = new ClientId("acme");
      UUID token1 = UUID.randomUUID();
      UUID token2 = UUID.randomUUID();
      Instant created = Instant.parse("2026-10-08T10:15:30Z");

      Tx tx = Tx.of(conn);
      assertThat(invoke(instance, "insert", tx, id1, acme, open, new BigDecimal("19.95"), "first", token1, created))
          .isEqualTo(1);
      assertThat(invoke(instance, "insert", tx, id2, acme, closed, new BigDecimal("5.00"), null, token2, created))
          .isEqualTo(1);

      Optional<?> found = (Optional<?>) invoke(instance, "findById", conn, id1, acme);
      assertThat(found).isPresent();
      assertThat(found.get().toString())
          .contains("id=ItemId[value=itm_1]")
          .contains("clientId=acme")
          .contains("status=OPEN")
          .contains("amount=19.95")
          .contains("note=first")
          .contains("token=" + token1)
          .contains("createdAt=" + created);

      Optional<?> missing = (Optional<?>) invoke(instance, "findById", conn, id3, acme);
      assertThat(missing).isEmpty();

      List<?> byIds = (List<?>) invoke(instance, "findByIds", conn, List.of(id1, id2, id3), acme);
      assertThat(byIds).hasSize(2);

      // Empty IN-list must return empty list cleanly without SQL syntax error
      List<?> emptyIn = (List<?>) invoke(instance, "findByIds", conn, List.of(), acme);
      assertThat(emptyIn).isEmpty();

      // Scalar long + unchecked method (no throws SQLException)
      assertThat(invoke(instance, "countForClient", conn, acme)).isEqualTo(2L);

      // @Nullable scalar return
      assertThat(invoke(instance, "noteOf", conn, id1)).isEqualTo("first");
      assertThat(invoke(instance, "noteOf", conn, id3)).isNull();

      // void mutation
      invoke(instance, "deleteById", tx, id2);
      assertThat(invoke(instance, "countForClient", conn, acme)).isEqualTo(1L);

      // 3. Statement tracing uses -- name: <methodName>
      verifyTracingHeader(implClass, instance, id1, acme);
    }
  }

  private void verifyTracingHeader(Class<?> implClass, Object instance, Object id1, ClientId acme)
      throws Exception {
    Field findSqlField = implClass.getField("FIND_BY_ID_SQL");
    String findSql = (String) findSqlField.get(null);
    assertThat(findSql).startsWith("-- name: findById\nSELECT ");

    Path cfgDir = dir.resolve("trace-cfg");
    Files.createDirectories(cfgDir);
    Files.writeString(
        cfgDir.resolve("application.yaml"),
        """
        database:
          instances:
            main: { url: %s, username: %s, password: %s }
        """
            .formatted(pg.jdbcUrl(), pg.username(), pg.password()),
        StandardCharsets.UTF_8);
    App def =
        App.create(
            "sql-queries-trace",
            AppOptions.builder().configDirectory(cfgDir).environment(Map.of()).build());
    Databases.declare(def);
    try (Running<Databases> app = def.start(Databases::build)) {
      DataSource ds = app.services().defaultInstance().dataSource();
      TraceRig rig = TraceRig.keepingAll();
      Span root = rig.tracer().root(Kind.SERVER, "GET /items", Origin.none());
      try {
        root.run(
            () -> {
              try (Connection c = ds.getConnection()) {
                invoke(instance, "findById", c, id1, acme);
                invoke(instance, "countForClient", c, acme);
              }
            });
      } finally {
        root.end();
      }
      List<SpanData> dbSpans =
          rig.spans().stream().filter(s -> s.name().startsWith("db ")).toList();
      assertThat(dbSpans.stream().map(SpanData::name))
          .containsExactly("db findById", "db countForClient");
      assertThat(TraceRig.str(rig.named("db findById"), Attr.QUERY_TEXT)).isEqualTo(findSql);
    }
  }

  // ---- compile-time error diagnostics --------------------------------------------------------

  @Test
  void unknownSqlParamFailsCompilation() throws Exception {
    CompileResult result =
        compile(
            dir.resolve("err-unknown"),
            Map.of(
                "bad.BadSql",
                """
                package bad;
                import io.logres.seroni.database.sql.Sql;
                import io.logres.seroni.database.sql.SqlQueries;
                import java.sql.Connection;
                @SqlQueries
                public interface BadSql {
                  @Sql("SELECT count(*) FROM items WHERE id = :missingParam")
                  long count(Connection conn, String id);
                }
                """));

    assertThat(result.success()).isFalse();
    assertThat(result.diagnosticsText())
        .contains(":missingParam")
        .contains("no matching Java parameter");
  }

  @Test
  void unusedJavaParamFailsCompilation() throws Exception {
    CompileResult result =
        compile(
            dir.resolve("err-unused"),
            Map.of(
                "bad.UnusedSql",
                """
                package bad;
                import io.logres.seroni.database.sql.Sql;
                import io.logres.seroni.database.sql.SqlQueries;
                import java.sql.Connection;
                @SqlQueries
                public interface UnusedSql {
                  @Sql("SELECT count(*) FROM items WHERE id = :id")
                  long count(Connection conn, String id, String extraUnused);
                }
                """));

    assertThat(result.success()).isFalse();
    assertThat(result.diagnosticsText())
        .contains("extraUnused")
        .contains("not referenced in SQL");
  }

  @Test
  void invalidReturnTypeFailsCompilation() throws Exception {
    CompileResult mutationBadReturn =
        compile(
            dir.resolve("err-mut-ret"),
            Map.of(
                "bad.BadMutSql",
                """
                package bad;
                import io.logres.seroni.database.sql.Sql;
                import io.logres.seroni.database.sql.SqlQueries;
                import java.sql.Connection;
                @SqlQueries
                public interface BadMutSql {
                  @Sql("DELETE FROM items WHERE id = :id")
                  String deleteItem(Connection conn, String id);
                }
                """));
    assertThat(mutationBadReturn.success()).isFalse();
    assertThat(mutationBadReturn.diagnosticsText())
        .contains("mutation SQL")
        .contains("void, int, or long");

    CompileResult selectVoid =
        compile(
            dir.resolve("err-sel-void"),
            Map.of(
                "bad.BadSelSql",
                """
                package bad;
                import io.logres.seroni.database.sql.Sql;
                import io.logres.seroni.database.sql.SqlQueries;
                import java.sql.Connection;
                @SqlQueries
                public interface BadSelSql {
                  @Sql("SELECT id FROM items")
                  void listIds(Connection conn);
                }
                """));
    assertThat(selectVoid.success()).isFalse();
    assertThat(selectVoid.diagnosticsText()).contains("cannot return void");

    CompileResult missingConn =
        compile(
            dir.resolve("err-no-conn"),
            Map.of(
                "bad.NoConnSql",
                """
                package bad;
                import io.logres.seroni.database.sql.Sql;
                import io.logres.seroni.database.sql.SqlQueries;
                @SqlQueries
                public interface NoConnSql {
                  @Sql("SELECT count(*) FROM items WHERE id = :id")
                  long count(String id);
                }
                """));
    assertThat(missingConn.success()).isFalse();
    assertThat(missingConn.diagnosticsText())
        .contains("first parameter")
        .contains("java.sql.Connection");
  }

  // ---- PostgreSQL 18 SqlSchemaCheck pass & fail cases ----------------------------------------

  @Test
  void sqlSchemaCheckCollectsAllFailingStatementsOnAutoCommitAndTransactionalConnections()
      throws Exception {
    List<SqlStatement> mixed =
        List.of(
            new SqlStatement("validQuery", "SELECT id, client_id FROM items WHERE id = ?"),
            new SqlStatement("typoColumn", "SELECT nonexistent_col FROM items WHERE id = ?"),
            new SqlStatement("missingTable", "DELETE FROM ghost_table WHERE id = ?"),
            new SqlStatement("badSyntax", "SELECT FROM WHERE ???"));

    try (Connection conn = DriverManager.getConnection(pg.jdbcUrl(), pg.username(), pg.password())) {
      // Auto-commit mode
      assertThatThrownBy(() -> SqlSchemaCheck.verify(conn, mixed))
          .isInstanceOf(SqlSchemaCheck.SchemaCheckException.class)
          .satisfies(
              ex -> {
                SqlSchemaCheck.SchemaCheckException sce = (SqlSchemaCheck.SchemaCheckException) ex;
                assertThat(sce.failures()).hasSize(3);
                assertThat(sce.failures().stream().map(SqlSchemaCheck.Failure::name))
                    .containsExactly("typoColumn", "missingTable", "badSyntax");
                assertThat(sce.getMessage())
                    .contains("typoColumn")
                    .contains("nonexistent_col")
                    .contains("missingTable")
                    .contains("ghost_table")
                    .contains("badSyntax");
              });

      // Transactional mode (autoCommit = false): savepoints allow collecting all 3 failures
      conn.setAutoCommit(false);
      assertThatThrownBy(() -> SqlSchemaCheck.verify(conn, mixed))
          .isInstanceOf(SqlSchemaCheck.SchemaCheckException.class)
          .satisfies(
              ex ->
                  assertThat(((SqlSchemaCheck.SchemaCheckException) ex).failures()).hasSize(3));
      conn.rollback();
    }
  }

  // ---- test helpers --------------------------------------------------------------------------

  private record CompileResult(boolean success, List<Diagnostic<? extends JavaFileObject>> diagnostics) {
    String diagnosticsText() {
      StringBuilder sb = new StringBuilder();
      for (Diagnostic<? extends JavaFileObject> d : diagnostics) {
        sb.append(d.getKind())
            .append(" line ")
            .append(d.getLineNumber())
            .append(": ")
            .append(d.getMessage(null))
            .append('\n');
      }
      return sb.toString();
    }
  }

  private static CompileResult compile(Path outDir, Map<String, String> sources) throws IOException {
    JavaCompiler javac = ToolProvider.getSystemJavaCompiler();
    DiagnosticCollector<JavaFileObject> diagnostics = new DiagnosticCollector<>();
    StringWriter log = new StringWriter();
    List<JavaFileObject> units =
        sources.entrySet().stream()
            .map(e -> (JavaFileObject) new MemorySource(e.getKey(), e.getValue()))
            .toList();
    Files.createDirectories(outDir);
    try (StandardJavaFileManager fm = javac.getStandardFileManager(diagnostics, null, null)) {
      List<String> opts =
          new ArrayList<>(
              List.of(
                  "-d",
                  outDir.toString(),
                  "-cp",
                  System.getProperty("java.class.path") + java.io.File.pathSeparator + outDir,
                  "-Xlint:all,-processing",
                  "--release",
                  "25"));
      JavaCompiler.CompilationTask task = javac.getTask(log, fm, diagnostics, opts, null, units);
      task.setProcessors(List.of(new SqlQueriesProcessor()));
      boolean ok = Boolean.TRUE.equals(task.call());
      return new CompileResult(ok, diagnostics.getDiagnostics());
    }
  }

  private static Object invoke(Object target, String name, Object... args) throws Exception {
    for (Method m : target.getClass().getMethods()) {
      if (m.getName().equals(name) && m.getParameterCount() == args.length) {
        try {
          return m.invoke(target, args);
        } catch (InvocationTargetException e) {
          if (e.getCause() instanceof Exception cause) {
            throw cause;
          }
          throw e;
        }
      }
    }
    throw new AssertionError("No method " + name + " with " + args.length + " params on " + target.getClass());
  }

  private static final class MemorySource extends SimpleJavaFileObject {
    private final String text;

    MemorySource(String className, String text) {
      super(
          URI.create("string:///" + className.replace('.', '/') + Kind.SOURCE.extension),
          Kind.SOURCE);
      this.text = text;
    }

    @Override
    public CharSequence getCharContent(boolean ignoreEncodingErrors) {
      return text;
    }
  }
}
