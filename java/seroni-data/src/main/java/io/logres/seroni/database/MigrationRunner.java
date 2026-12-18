package io.logres.seroni.database;

import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Applies migration sets to one database (database contract, section 2).
 *
 * <p>The whole run holds a PostgreSQL advisory lock, so instances starting together apply each
 * file once. Everything is checked before anything is applied; each file then runs in its own
 * transaction together with its history row, except a file whose first line is {@link
 * #NO_TRANSACTION_MARKER}: it runs outside a transaction, the runner checks that it left no
 * INVALID index, and its history row is written after it.
 */
final class MigrationRunner {

  private static final Logger LOG = LoggerFactory.getLogger(MigrationRunner.class);

  /** Session-level advisory lock key: the bytes of "FW_MIGRA". */
  static final long ADVISORY_LOCK_KEY = 0x46575F4D49475241L;

  /**
   * How often a runner tries the advisory lock while another holds it. It tries ({@code
   * pg_try_advisory_lock}) rather than waits in {@code pg_advisory_lock}: a session waiting inside a
   * statement holds a snapshot, a concurrent index build of the holder's waits for that snapshot,
   * and the deadlock detector then ends one of the two.
   */
  static final long LOCK_POLL_MILLIS = 200;

  /**
   * As the first line of a file, runs the file outside a transaction (database contract, section
   * 2): for a statement PostgreSQL refuses in one, such as {@code CREATE INDEX CONCURRENTLY}. The
   * file holds one statement, safe to run again ({@code IF NOT EXISTS}). It is sqlx's marker too.
   */
  static final String NO_TRANSACTION_MARKER = "-- no-transaction";

  private static final String INSERT_HISTORY =
      "INSERT INTO fw_schema_history (module, version, description, checksum, applied_at) "
          + "VALUES (?, ?, ?, ?, now())";

  /**
   * The indexes of the current schema that are INVALID and that no session is building: what a
   * failed or cancelled {@code CREATE INDEX CONCURRENTLY} leaves, and what {@code IF NOT EXISTS}
   * then passes over. A partitioned index (relkind 'I') is left out: one made {@code ON ONLY} a
   * parent is invalid by design until every partition's index is attached.
   */
  private static final String INVALID_INDEXES =
      """
      SELECT quote_ident(c.relname) FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE NOT i.indisvalid AND c.relkind = 'i' AND n.nspname = current_schema()
         AND NOT EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = i.indexrelid)
       ORDER BY c.relname""";

  private static final Pattern FILE = Pattern.compile("V(\\d+)__(.+)\\.sql");

  private static final String CREATE_HISTORY =
      """
      CREATE TABLE IF NOT EXISTS fw_schema_history (
          module      text        NOT NULL,
          version     int         NOT NULL,
          description text        NOT NULL,
          checksum    text        NOT NULL,
          applied_at  timestamptz NOT NULL,
          PRIMARY KEY (module, version)
      )""";

  private record Applied(int version, String description, String checksum) {}

  private record MigrationFile(
      String module, int version, String description, String fileName, String checksum, String sql) {

    boolean noTransaction() {
      return noTransactionMarker(sql);
    }
  }

  /** Whether the first line of a file's text is {@link #NO_TRANSACTION_MARKER}. */
  static boolean noTransactionMarker(String sql) {
    int end = sql.indexOf('\n');
    String first = end < 0 ? sql : sql.substring(0, end);
    return first.stripTrailing().equals(NO_TRANSACTION_MARKER);
  }

  private final String databaseName;
  private final DataSource dataSource;
  private final List<MigrationSet> sets;
  private final List<Problem> problems = new ArrayList<>();

  MigrationRunner(String databaseName, DataSource dataSource, List<MigrationSet> sets) {
    this.databaseName = databaseName;
    this.dataSource = dataSource;
    this.sets = sets;
  }

  /**
   * Runs the migrations.
   *
   * @throws StartupException naming the module, file and database error
   */
  void run() {
    // Read the files first: nothing is locked while the classpath is being read.
    Map<String, List<MigrationFile>> files = new HashMap<>();
    List<String> moduleOrder = new ArrayList<>();
    for (MigrationSet set : sets) {
      if (!moduleOrder.contains(set.module())) {
        moduleOrder.add(set.module());
      }
      files.computeIfAbsent(set.module(), m -> new ArrayList<>()).addAll(readSet(set));
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }

    try (Connection c = dataSource.getConnection()) {
      c.setAutoCommit(true);
      lock(c);
      try {
        migrate(c, moduleOrder, files);
      } finally {
        unlock(c);
      }
    } catch (SQLException e) {
      throw new StartupException(
          List.of(
              new Problem(
                  null,
                  "database:" + databaseName,
                  null,
                  "migrations failed: " + e.getMessage(),
                  e)));
    }
  }

  private void migrate(
      Connection c, List<String> moduleOrder, Map<String, List<MigrationFile>> files)
      throws SQLException {
    try (Statement s = c.createStatement()) {
      s.execute(CREATE_HISTORY);
    }
    Map<String, Map<Integer, Applied>> applied = readHistory(c);

    // Validate everything before applying anything.
    List<MigrationFile> pending = new ArrayList<>();
    for (String module : moduleOrder) {
      List<MigrationFile> moduleFiles = files.getOrDefault(module, List.of());
      checkDuplicates(module, moduleFiles);
      Map<Integer, Applied> done = applied.getOrDefault(module, Map.of());
      Map<Integer, MigrationFile> byVersion = new TreeMap<>();
      for (MigrationFile f : moduleFiles) {
        byVersion.putIfAbsent(f.version(), f);
      }
      int highestApplied = done.keySet().stream().mapToInt(Integer::intValue).max().orElse(0);
      for (Map.Entry<Integer, Applied> e : new TreeMap<>(done).entrySet()) {
        MigrationFile f = byVersion.get(e.getKey());
        if (f == null) {
          problems.add(
              Problem.of(
                  module,
                  "V" + e.getKey(),
                  "version "
                      + e.getKey()
                      + " ("
                      + e.getValue().description()
                      + ") was applied but its file is gone"));
        } else if (!f.checksum().equals(e.getValue().checksum())) {
          problems.add(
              Problem.of(
                  module,
                  f.fileName(),
                  "changed after it was applied (applied checksum "
                      + e.getValue().checksum().substring(0, 12)
                      + "..., file checksum "
                      + f.checksum().substring(0, 12)
                      + "...); applied migrations must never be edited, add a new version"));
        }
      }
      for (MigrationFile f : byVersion.values()) {
        if (done.containsKey(f.version())) {
          continue;
        }
        if (f.version() < highestApplied) {
          problems.add(
              Problem.of(
                  module,
                  f.fileName(),
                  "was never applied, but a higher version ("
                      + highestApplied
                      + ") already was; versions must not be added below the applied ones"));
        } else {
          pending.add(f);
        }
      }
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }

    for (MigrationFile f : pending) {
      apply(c, f);
    }
  }

  private void apply(Connection c, MigrationFile f) throws SQLException {
    LOG.info(
        "applying migration {} of module '{}'{}",
        f.fileName(),
        f.module(),
        f.noTransaction() ? " outside a transaction" : "");
    if (f.noTransaction()) {
      applyWithoutTransaction(c, f);
      return;
    }
    c.setAutoCommit(false);
    try {
      try (Statement s = c.createStatement()) {
        s.setEscapeProcessing(false);
        s.execute(f.sql());
      }
      insertHistory(c, f);
      c.commit();
    } catch (SQLException e) {
      try {
        c.rollback();
      } catch (SQLException rollbackFailure) {
        e.addSuppressed(rollbackFailure);
      }
      throw new StartupException(
          List.of(
              new Problem(
                  f.module(),
                  f.fileName(),
                  null,
                  "migration failed and was rolled back: " + e.getMessage(),
                  e)));
    } finally {
      c.setAutoCommit(true);
    }
  }

  /**
   * Runs a file marked with {@link #NO_TRANSACTION_MARKER} on its own (the connection is in
   * auto-commit), checks that it left no INVALID index, and writes its history row. Nothing is
   * rolled back: a file that fails, or an INVALID index, leaves no history row, so the file runs
   * again at the next start.
   */
  private static void applyWithoutTransaction(Connection c, MigrationFile f) {
    try (Statement s = c.createStatement()) {
      s.setEscapeProcessing(false);
      s.execute(f.sql());
    } catch (SQLException e) {
      throw failed(
          f,
          "migration failed; it ran outside a transaction, so nothing was rolled back: "
              + e.getMessage(),
          e);
    }
    List<String> invalid = new ArrayList<>();
    try (Statement s = c.createStatement();
        ResultSet rs = s.executeQuery(INVALID_INDEXES)) {
      while (rs.next()) {
        invalid.add(rs.getString(1));
      }
    } catch (SQLException e) {
      throw failed(f, "cannot check for invalid indexes: " + e.getMessage(), e);
    }
    if (!invalid.isEmpty()) {
      throw failed(f, invalidIndexesMessage(invalid), null);
    }
    try {
      insertHistory(c, f);
    } catch (SQLException e) {
      throw failed(
          f,
          "migration ran but its history row could not be written (it runs again at the next"
              + " start): "
              + e.getMessage(),
          e);
    }
  }

  /** The problem for INVALID indexes found after a file without a transaction; Go's text. */
  static String invalidIndexesMessage(List<String> names) {
    StringBuilder drops = new StringBuilder();
    for (String n : names) {
      drops.append("DROP INDEX CONCURRENTLY ").append(n).append("; ");
    }
    return "INVALID index "
        + String.join(", ", names)
        + ": a CREATE INDEX CONCURRENTLY that failed or was cancelled leaves one, and IF NOT EXISTS"
        + " passes over it. The file is not recorded as applied; run "
        + drops
        + "and start again";
  }

  private static StartupException failed(
      MigrationFile f, String message, @Nullable Throwable cause) {
    return new StartupException(
        List.of(new Problem(f.module(), f.fileName(), null, message, cause)));
  }

  private static void insertHistory(Connection c, MigrationFile f) throws SQLException {
    try (PreparedStatement ps = c.prepareStatement(INSERT_HISTORY)) {
      ps.setString(1, f.module());
      ps.setInt(2, f.version());
      ps.setString(3, f.description());
      ps.setString(4, f.checksum());
      ps.executeUpdate();
    }
  }

  private static Map<String, Map<Integer, Applied>> readHistory(Connection c) throws SQLException {
    Map<String, Map<Integer, Applied>> out = new HashMap<>();
    try (Statement s = c.createStatement();
        ResultSet rs = s.executeQuery("SELECT module, version, description, checksum FROM fw_schema_history")) {
      while (rs.next()) {
        out.computeIfAbsent(rs.getString(1), m -> new HashMap<>())
            .put(rs.getInt(2), new Applied(rs.getInt(2), rs.getString(3), rs.getString(4)));
      }
    }
    return out;
  }

  private void checkDuplicates(String module, List<MigrationFile> moduleFiles) {
    Map<Integer, String> seen = new HashMap<>();
    Set<Integer> reported = new HashSet<>();
    for (MigrationFile f : moduleFiles) {
      String other = seen.putIfAbsent(f.version(), f.fileName());
      if (other != null && reported.add(f.version())) {
        problems.add(
            Problem.of(
                module,
                f.fileName(),
                "has the same version (" + f.version() + ") as " + other));
      }
    }
  }

  private List<MigrationFile> readSet(MigrationSet set) {
    List<ClasspathFiles.Entry> entries;
    try {
      entries = ClasspathFiles.list(set.loader(), set.location());
    } catch (IOException e) {
      problems.add(
          new Problem(
              set.module(),
              set.location(),
              null,
              "cannot read migration location: " + e.getMessage(),
              e));
      return List.of();
    }
    if (entries.isEmpty()) {
      problems.add(
          Problem.of(
              set.module(),
              set.location(),
              "migration location not found or empty on the classpath"));
      return List.of();
    }
    List<MigrationFile> out = new ArrayList<>();
    for (ClasspathFiles.Entry e : entries) {
      if (!e.name().endsWith(".sql")) {
        continue;
      }
      Matcher m = FILE.matcher(e.name());
      if (!m.matches()) {
        problems.add(
            Problem.of(
                set.module(), e.name(), "does not match V<version>__<description>.sql"));
        continue;
      }
      int version;
      try {
        version = Integer.parseInt(m.group(1));
      } catch (NumberFormatException ex) {
        version = 0;
      }
      if (version < 1) {
        problems.add(Problem.of(set.module(), e.name(), "version must be a positive integer"));
        continue;
      }
      out.add(
          new MigrationFile(
              set.module(),
              version,
              m.group(2).replace('_', ' '),
              e.name(),
              sha256(e.bytes()),
              new String(e.bytes(), StandardCharsets.UTF_8)));
    }
    return out;
  }

  /** Takes the advisory lock, trying every {@link #LOCK_POLL_MILLIS} until it is free. */
  private static void lock(Connection c) throws SQLException {
    try (PreparedStatement ps = c.prepareStatement("SELECT pg_try_advisory_lock(?)")) {
      ps.setLong(1, ADVISORY_LOCK_KEY);
      while (true) {
        try (ResultSet rs = ps.executeQuery()) {
          if (rs.next() && rs.getBoolean(1)) {
            return;
          }
        }
        try {
          Thread.sleep(LOCK_POLL_MILLIS);
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new SQLException("interrupted while waiting for the migration lock", e);
        }
      }
    }
  }

  private static void unlock(Connection c) {
    try (PreparedStatement ps = c.prepareStatement("SELECT pg_advisory_unlock(?)")) {
      ps.setLong(1, ADVISORY_LOCK_KEY);
      ps.execute();
    } catch (SQLException e) {
      LOG.warn("could not release the migration advisory lock", e);
    }
  }

  private static String sha256(byte[] bytes) {
    try {
      return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is always available", e);
    }
  }
}
