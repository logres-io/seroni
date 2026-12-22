package io.logres.seroni.modules;

import io.logres.seroni.modules.CompiledCode.Import;
import io.logres.seroni.modules.Declaration.Owner;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.SortedMap;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.stream.Stream;

/**
 * Checks that the modules of an application reach each other only as {@code modules.yaml} says:
 * which packages each may use, and which tables its SQL may read and write (contract {@code
 * docs/contracts/module-boundaries.md}). Call it from a test of the application:
 *
 * <pre>{@code
 * @Test
 * void theModuleBoundariesHold() {
 *   ModuleBoundaries.verify(Path.of(""));
 * }
 * }</pre>
 *
 * <h2>Paths</h2>
 *
 * <p>{@code modules.yaml} and {@code modules.baseline} are in the application's directory, the one
 * with its {@code pom.xml}. Every path in them is relative to a <em>source root</em>: {@code
 * src/main/java}, {@code src/main/java-generated}, {@code src/main/sql} and {@code
 * src/main/resources}, read as one tree. So a package is {@code com/example/orders}, which covers its
 * classes and its {@code .sql} files in any of the roots, and a migration set is {@code
 * db/migration/orders}. A module names both:
 *
 * <pre>{@code
 * version: 1
 * roots: [com/example/app]
 * modules:
 *   orders:
 *     paths: [com/example/app/orders, db/migration/orders]
 * }</pre>
 *
 * <p>Any {@code .sql} file under {@code db/migration/} is a migration. A table that a migration of the
 * application creates and no module owns is a finding; a framework's table, whose migration is in its
 * jar, is not checked.
 *
 * <h2>What is read</h2>
 *
 * <p>Uses between packages come from the compiled classes in {@code target/classes}; test classes are
 * not read. SQL comes from the {@code .sql} files and from the strings and annotation values of the
 * classes whose source is in {@code src/main/java} (generated classes repeat what is read already).
 * The compiler copies a {@code static final} primitive or string constant into the code that uses it
 * and leaves no reference behind, so a use of another package for its constants only is not seen.
 *
 * <h2>The baseline</h2>
 *
 * <p>Run the test with {@code -Dseroni.modules.baseline=update} to remove the fixed lines of {@code
 * modules.baseline}, or with {@code -Dseroni.modules.baseline=accept-new} to also add the findings
 * there are, on the day the check is introduced.
 */
public final class ModuleBoundaries {

  private static final String BASELINE = "modules.baseline";
  private static final String PROPERTY = "seroni.modules.baseline";
  private static final List<String> SOURCE_ROOTS =
      List.of("src/main/java", "src/main/java-generated", "src/main/sql", "src/main/resources");
  private static final String BASELINE_HEADER =
      """
      # Findings of the module boundary check that existed when it was introduced. This file only shrinks:
      # fix one, then run the test with -Dseroni.modules.baseline=update. Do not add a line to get past the check.
      """;

  private ModuleBoundaries() {}

  /**
   * One breach of {@code modules.yaml}.
   *
   * @param key identifies it in the baseline; it holds no line number
   * @param detail where it is and what to do
   * @param recordable whether the baseline may hold it; a mistake in the declaration may not
   */
  public record Finding(String key, String detail, boolean recordable) {}

  /**
   * The findings set against the baseline.
   *
   * @param newFindings the findings the baseline does not excuse, sorted by key
   * @param fixed the lines of the baseline whose finding is gone
   * @param baselined how many findings the baseline excuses
   */
  public record Report(List<Finding> newFindings, List<String> fixed, int baselined) {

    /** Copies the lists. */
    public Report {
      newFindings = List.copyOf(newFindings);
      fixed = List.copyOf(fixed);
    }

    /**
     * Whether the check passes.
     *
     * @return true when there is nothing new and nothing fixed still listed
     */
    public boolean holds() {
      return newFindings.isEmpty() && fixed.isEmpty();
    }

    /**
     * Every new finding and fixed line, one a line.
     *
     * @return the message a failing test shows
     */
    public String message() {
      StringBuilder out = new StringBuilder();
      out.append("module boundaries: ")
          .append(newFindings.size())
          .append(" new, ")
          .append(fixed.size())
          .append(" fixed but still in the baseline");
      newFindings.forEach(f -> out.append("\n  ").append(f.detail()));
      fixed.forEach(
          key ->
              out.append("\n  ")
                  .append(BASELINE)
                  .append(": \"")
                  .append(key)
                  .append("\" is fixed; remove it (-D" + PROPERTY + "=update)"));
      return out.toString();
    }
  }

  /** The declaration is wrong, so the check does not run. */
  public static final class DeclarationException extends RuntimeException {

    private static final long serialVersionUID = 1L;

    DeclarationException(String message) {
      super(message);
    }
  }

  /**
   * Fails unless the boundaries hold. With the system property {@code seroni.modules.baseline} set to
   * {@code update} or {@code accept-new}, rewrites the baseline first.
   *
   * @param application the application's directory, holding {@code modules.yaml}
   * @throws AssertionError listing every new finding and every fixed line of the baseline
   * @throws DeclarationException when {@code modules.yaml} is wrong
   * @throws IllegalStateException when the application is not compiled
   */
  public static void verify(Path application) {
    String mode = System.getProperty(PROPERTY);
    Report report;
    if (mode == null || mode.isEmpty()) {
      report = check(application);
    } else if (mode.equals("update") || mode.equals("accept-new")) {
      report = updateBaseline(application, mode.equals("accept-new"));
    } else {
      throw new IllegalArgumentException(
          "-D" + PROPERTY + " is \"" + mode + "\"; it is update or accept-new");
    }
    if (!report.holds()) {
      throw new AssertionError(report.message());
    }
  }

  /**
   * Checks without failing and without writing.
   *
   * @param application the application's directory
   * @return the findings set against the baseline
   */
  public static Report check(Path application) {
    return compare(findings(application), readBaseline(application));
  }

  /**
   * Removes the fixed lines from {@code modules.baseline}, and removes the file when none is left.
   *
   * @param application the application's directory
   * @param acceptNew also add the new findings that may be recorded
   * @return what is still wrong afterwards
   */
  public static Report updateBaseline(Path application, boolean acceptNew) {
    List<Finding> found = findings(application);
    List<String> old = readBaseline(application);
    Report before = compare(found, old);
    Set<String> keep = new TreeSet<>(old);
    before.fixed().forEach(keep::remove);
    if (acceptNew) {
      before.newFindings().stream().filter(Finding::recordable).forEach(f -> keep.add(f.key()));
    }
    writeBaseline(application, keep);
    return compare(found, List.copyOf(keep));
  }

  private static List<Finding> findings(Path application) {
    Declaration declaration = Declaration.read(application);
    CompiledCode code =
        CompiledCode.read(
            application.resolve("target/classes"), application.resolve("src/main/java"));
    List<Path> roots =
        SOURCE_ROOTS.stream().map(application::resolve).filter(Files::isDirectory).toList();
    // a generated package may exist only as classes
    List<Path> places = new ArrayList<>(roots);
    places.add(application.resolve("target/classes"));
    return findings(declaration, code, roots, places);
  }

  /**
   * The findings, sorted by key, of code already read; {@code roots} hold the SQL and {@code places}
   * are where a declared path may be.
   */
  static List<Finding> findings(
      Declaration declaration, CompiledCode code, List<Path> roots, List<Path> places) {
    requirePaths(declaration, places);
    Map<String, Finding> out = new TreeMap<>();
    checkImports(declaration, code, out);
    checkCycles(declaration, out);
    checkSql(declaration, code, roots, out);
    return List.copyOf(out.values());
  }

  static Report compare(List<Finding> found, List<String> baseline) {
    Set<String> excused = new HashSet<>(baseline);
    Set<String> present = new HashSet<>();
    List<Finding> fresh = new ArrayList<>();
    int baselined = 0;
    for (Finding f : found) {
      present.add(f.key());
      if (f.recordable() && excused.contains(f.key())) {
        baselined++;
      } else {
        fresh.add(f);
      }
    }
    return new Report(
        fresh, baseline.stream().filter(k -> !present.contains(k)).toList(), baselined);
  }

  private static void add(Map<String, Finding> out, String key, boolean recordable, String detail) {
    out.putIfAbsent(key, new Finding(key, detail, recordable));
  }

  private static void requirePaths(Declaration declaration, List<Path> places) {
    List<String> paths = new ArrayList<>(declaration.roots());
    paths.addAll(declaration.shared());
    paths.addAll(declaration.queries());
    declaration.modules().values().forEach(m -> {
      paths.addAll(m.paths());
      paths.addAll(m.queries());
    });
    for (String p : paths) {
      if (places.stream().noneMatch(root -> Files.exists(root.resolve(p)))) {
        throw new DeclarationException(
            Declaration.FILE + ": \"" + p + "\" is in none of the source roots");
      }
    }
  }

  private static void checkImports(
      Declaration declaration, CompiledCode code, Map<String, Finding> out) {
    for (String unit : code.units()) {
      if (declaration.ownerOf(unit) instanceof Owner.Unowned) {
        add(out, "unplaced " + unit, false,
            unit + ": the package belongs to no module; add it to a module's paths, to shared or to"
                + " roots in " + Declaration.FILE);
      }
    }
    Set<Import> used = new HashSet<>(); // by module names
    for (Import imported : code.imports()) {
      String from = imported.from();
      String to = imported.to();
      Owner fromOwner = declaration.ownerOf(from);
      Owner toOwner = declaration.ownerOf(to);
      if (fromOwner instanceof Owner.Root || fromOwner instanceof Owner.Unowned) {
        continue;
      }
      String key = "import " + from + " -> " + to;
      switch (toOwner) {
        case Owner.Unowned ignored -> {} // reported at the package itself
        case Owner.Shared ignored -> {}
        case Owner.Root ignored ->
            add(out, key, true,
                from + " uses " + to + ", which puts the application together; only a root may");
        case Owner.Of(String target) -> {
          if (fromOwner instanceof Owner.Of(String module)) {
            if (!module.equals(target)) {
              used.add(new Import(module, target));
              if (!declaration.module(module).uses().contains(target)) {
                add(out, key, true,
                    from + " uses " + to + ", but module " + module + " does not use module "
                        + target);
              }
            }
          } else {
            add(out, key, true,
                from + " is shared, so it may not use module " + target + " (" + to + ")");
          }
        }
      }
    }
    declaration.modules().forEach((name, module) -> {
      for (String use : module.uses()) {
        if (!used.contains(new Import(name, use))) {
          add(out, "unneeded-use " + name + " -> " + use, false,
              "module " + name + " no longer uses module " + use + "; remove it from uses in "
                  + Declaration.FILE);
        }
      }
    });
  }

  /** Reports each declared use that is part of a circle of modules. */
  private static void checkCycles(Declaration declaration, Map<String, Finding> out) {
    declaration.modules().forEach((name, module) -> {
      for (String use : module.uses()) {
        if (reaches(declaration, use, name)) {
          add(out, "cycle " + name + " -> " + use, true,
              "module " + name + " uses module " + use + ", which leads back to " + name);
        }
      }
    });
  }

  private static boolean reaches(Declaration declaration, String from, String to) {
    Set<String> seen = new HashSet<>(Set.of(from));
    Deque<String> queue = new ArrayDeque<>(seen);
    while (!queue.isEmpty()) {
      String next = queue.remove();
      if (next.equals(to)) {
        return true;
      }
      for (String use : declaration.module(next).uses()) {
        if (seen.add(use)) {
          queue.add(use);
        }
      }
    }
    return false;
  }

  private static void checkSql(
      Declaration declaration, CompiledCode code, List<Path> roots, Map<String, Finding> out) {
    Tables owned = tableOwners(declaration, roots);
    Map<String, String> tables = owned.owners();
    for (String table : owned.unowned()) {
      add(out, "unowned " + table, false,
          "table " + table + ": its migration is in no module, so nothing checks who uses it; name it"
              + " in its module's tables in " + Declaration.FILE);
    }
    Set<Read> readsUsed = new HashSet<>();
    Map<String, String> claimed = new HashMap<>();
    declaration.modules().forEach((name, module) -> {
      SortedMap<String, Path> files = sqlUnder(roots, module.paths());
      files.keySet().removeIf(
          f -> isMigration(f)
              || !(declaration.ownerOf(parent(f)) instanceof Owner.Of(String owner)
                  && owner.equals(name)));
      for (String query : module.queries()) {
        String previous = claimed.put(query, name);
        if (previous != null) {
          throw new DeclarationException(
              Declaration.FILE + ": " + query + " is claimed by both " + previous + " and " + name);
        }
        files.put(query, find(roots, query));
      }
      files.forEach(
          (file, path) ->
              report(declaration, tables, name, file, read(path), 1, readsUsed, out));
    });
    for (String file : sqlUnder(roots, declaration.queries()).keySet()) {
      if (!claimed.containsKey(file)) {
        add(out, "unclaimed " + file, false,
            file + ": no module claims this file; name it in a module's queries in "
                + Declaration.FILE);
      }
    }
    for (CompiledCode.Literal literal : code.literals()) {
      if (declaration.ownerOf(literal.unit()) instanceof Owner.Of(String module)
          && SqlTables.isSql(literal.text())) {
        report(declaration, tables, module, literal.file(), literal.text(), literal.line(),
            readsUsed, out);
      }
    }
    declaration.modules().forEach((name, module) -> {
      for (String table : module.reads()) {
        if (!readsUsed.contains(new Read(name, table))) {
          add(out, "unneeded-read " + name + " -> " + table, false,
              "module " + name + " no longer reads " + table + "; remove it from reads in "
                  + Declaration.FILE);
        }
      }
    });
  }

  private record Read(String module, String table) {}

  /** {@code firstLine} is 0 where the line of the statement is not known. */
  private static void report(
      Declaration declaration,
      Map<String, String> tables,
      String module,
      String file,
      String sql,
      int firstLine,
      Set<Read> readsUsed,
      Map<String, Finding> out) {
    for (SqlTables.Use use : SqlTables.uses(sql, tables.keySet())) {
      String owner = tables.get(use.table());
      if (owner == null || owner.equals(module)) {
        continue;
      }
      String where = firstLine == 0 ? file : file + ":" + (firstLine + use.line() - 1);
      if (use.write()) {
        add(out, "write " + file + " -> " + use.table(), true,
            where + ": module " + module + " writes " + use.table() + ", a table of module " + owner
                + "; call that module instead");
        continue;
      }
      readsUsed.add(new Read(module, use.table()));
      if (!declaration.module(module).reads().contains(use.table())) {
        add(out, "read " + file + " -> " + use.table(), true,
            where + ": module " + module + " reads " + use.table() + ", a table of module " + owner
                + "; call that module, or name the table in reads");
      }
    }
  }

  /**
   * @param owners the module of each table that has one
   * @param unowned the tables of migrations in no module that no module names, sorted
   */
  private record Tables(Map<String, String> owners, List<String> unowned) {}

  /** The owner of each table: the module that names it, or whose migrations created it. */
  private static Tables tableOwners(Declaration declaration, List<Path> roots) {
    Map<String, String> tables = new HashMap<>();
    declaration.modules().forEach((name, module) -> {
      for (String table : module.tables()) {
        String previous = tables.put(table, name);
        if (previous != null) {
          throw new DeclarationException(
              Declaration.FILE + ": table " + table + " is claimed by both " + previous + " and "
                  + name);
        }
      }
    });
    Set<String> named = Set.copyOf(tables.keySet());
    // the tables the migrations leave, by module; "" has the migrations no module's paths cover
    SortedMap<String, Map<String, String>> created = new TreeMap<>();
    sqlUnder(roots, List.of(".")).forEach((file, path) -> {
      if (isMigration(file)) {
        String module =
            declaration.ownerOf(parent(file)) instanceof Owner.Of(String name) ? name : "";
        SqlTables.migrate(
            read(path), module, created.computeIfAbsent(module, key -> new TreeMap<>()));
      }
    });
    created.forEach((name, left) -> {
      for (String table : left.keySet()) {
        if (name.isEmpty() || named.contains(table)) {
          continue;
        }
        String previous = tables.put(table, name);
        if (previous != null) {
          throw new DeclarationException(
              "table " + table + " belongs to both " + previous + " and " + name
                  + ": its migrations are in one module only");
        }
      }
    });
    List<String> unowned =
        created.getOrDefault("", Map.of()).keySet().stream()
            .filter(table -> !tables.containsKey(table))
            .sorted()
            .toList();
    declaration.modules().forEach((name, module) -> {
      for (String table : module.reads()) {
        String owner = tables.get(table);
        if (owner == null || owner.equals(name)) {
          throw new DeclarationException(
              Declaration.FILE + ": module " + name + " reads \"" + table
                  + "\", which is no table of another module");
        }
      }
    });
    return new Tables(tables, unowned);
  }

  private static boolean isMigration(String file) {
    return ("/" + parent(file) + "/").contains("/db/migration/");
  }

  private static String parent(String file) {
    int slash = file.lastIndexOf('/');
    return slash < 0 ? "." : file.substring(0, slash);
  }

  /**
   * The {@code .sql} files at or below {@code paths} in any root, by their path relative to the root,
   * leaving out test data and directories whose name starts with a dot.
   */
  private static SortedMap<String, Path> sqlUnder(List<Path> roots, List<String> paths) {
    SortedMap<String, Path> out = new TreeMap<>();
    for (Path root : roots) {
      for (String p : paths) {
        Path start = p.equals(".") ? root : root.resolve(p);
        if (!Files.exists(start)) {
          continue;
        }
        try (Stream<Path> walk = Files.walk(start)) {
          walk.filter(f -> f.toString().endsWith(".sql") && Files.isRegularFile(f))
              .filter(f -> !skipped(start.relativize(f)))
              .forEach(f -> out.put(slashed(root.relativize(f)), f));
        } catch (IOException e) {
          throw new UncheckedIOException(e);
        }
      }
    }
    return out;
  }

  private static boolean skipped(Path belowStart) {
    Path directories = belowStart.getParent();
    if (directories == null) {
      return false;
    }
    for (Path part : directories) {
      String name = part.toString();
      if (name.equals("testdata") || name.startsWith(".")) {
        return true;
      }
    }
    return false;
  }

  private static String slashed(Path path) {
    return path.toString().replace(path.getFileSystem().getSeparator(), "/");
  }

  private static Path find(List<Path> roots, String file) {
    for (Path root : roots) {
      Path candidate = root.resolve(file);
      if (Files.isRegularFile(candidate)) {
        return candidate;
      }
    }
    throw new DeclarationException(Declaration.FILE + ": \"" + file + "\" is not a file");
  }

  private static String read(Path file) {
    try {
      return Files.readString(file);
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }

  private static List<String> readBaseline(Path application) {
    Path file = application.resolve(BASELINE);
    if (!Files.exists(file)) {
      return List.of();
    }
    return read(file)
        .lines()
        .map(String::strip)
        .filter(line -> !line.isEmpty() && !line.startsWith("#"))
        .distinct()
        .sorted(Comparator.naturalOrder())
        .toList();
  }

  private static void writeBaseline(Path application, Set<String> keys) {
    Path file = application.resolve(BASELINE);
    try {
      if (keys.isEmpty()) {
        Files.deleteIfExists(file);
        return;
      }
      Files.writeString(file, BASELINE_HEADER + String.join("\n", keys) + "\n");
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    }
  }
}
