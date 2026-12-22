package io.logres.seroni.modules;

import io.logres.seroni.modules.ModuleBoundaries.DeclarationException;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.SortedMap;
import java.util.TreeMap;
import org.jspecify.annotations.Nullable;
import org.snakeyaml.engine.v2.api.Load;
import org.snakeyaml.engine.v2.api.LoadSettings;
import org.snakeyaml.engine.v2.exceptions.YamlEngineException;

/** {@code modules.yaml}, read by hand: unknown keys are refused. */
record Declaration(
    List<String> roots,
    List<String> shared,
    List<String> queries,
    SortedMap<String, Module> modules) {

  static final String FILE = "modules.yaml";

  record Module(
      List<String> paths,
      List<String> uses,
      List<String> queries,
      List<String> tables,
      List<String> reads) {}

  /** What a unit or a file's directory belongs to. */
  sealed interface Owner {
    record Unowned() implements Owner {}

    record Root() implements Owner {}

    record Shared() implements Owner {}

    record Of(String module) implements Owner {}
  }

  /** A module that is declared; a name from {@link #ownerOf} or a validated {@code uses}. */
  Module module(String name) {
    return Objects.requireNonNull(modules.get(name), name);
  }

  /** The entry whose path covers {@code dir}, the longest one if several do. */
  Owner ownerOf(String dir) {
    Owner best = new Owner.Unowned();
    int length = -1;
    for (String p : roots) {
      if (p.length() > length && covers(p, dir)) {
        best = new Owner.Root();
        length = p.length();
      }
    }
    for (String p : shared) {
      if (p.length() > length && covers(p, dir)) {
        best = new Owner.Shared();
        length = p.length();
      }
    }
    for (var module : modules.entrySet()) {
      for (String p : module.getValue().paths()) {
        if (p.length() > length && covers(p, dir)) {
          best = new Owner.Of(module.getKey());
          length = p.length();
        }
      }
    }
    return best;
  }

  /** The path "." covers the top directory only: as a prefix it would cover everything. */
  private static boolean covers(String path, String dir) {
    return path.equals(dir) || (!path.equals(".") && dir.startsWith(path + "/"));
  }

  static Declaration read(Path application) {
    Path file = application.resolve(FILE);
    if (!Files.isRegularFile(file)) {
      throw new DeclarationException("no " + FILE + " in " + application.toAbsolutePath());
    }
    Object root;
    try {
      root =
          new Load(LoadSettings.builder().setLabel(FILE).build())
              .loadFromString(Files.readString(file));
    } catch (IOException e) {
      throw new UncheckedIOException(e);
    } catch (YamlEngineException | IllegalArgumentException e) {
      throw new DeclarationException(FILE + ": invalid YAML: " + e.getMessage());
    }
    Map<String, Object> top =
        mapping(root, "the top level", Set.of("version", "roots", "shared", "queries", "modules"));
    List<String> problems = new ArrayList<>();
    if (!(top.get("version") instanceof Number version && version.intValue() == 1)) {
      problems.add("version is " + top.get("version") + "; this check reads version 1");
    }
    SortedMap<String, Module> modules = new TreeMap<>();
    Object declared = top.get("modules");
    if (declared != null) {
      for (var entry : mapping(declared, "modules", null).entrySet()) {
        String name = entry.getKey();
        Map<String, Object> m =
            mapping(
                entry.getValue(),
                "module " + name,
                Set.of("paths", "uses", "queries", "tables", "reads"));
        modules.put(
            name,
            new Module(
                strings(m, "paths"),
                strings(m, "uses"),
                strings(m, "queries"),
                strings(m, "tables"),
                strings(m, "reads")));
      }
    }
    Declaration declaration =
        new Declaration(
            strings(top, "roots"), strings(top, "shared"), strings(top, "queries"), modules);
    declaration.validate(problems);
    if (!problems.isEmpty()) {
      throw new DeclarationException(FILE + ": " + String.join("; ", problems));
    }
    return declaration;
  }

  private void validate(List<String> problems) {
    if (modules.isEmpty()) {
      problems.add("no modules are declared");
    }
    Map<String, String> owners = new HashMap<>();
    claim("roots", roots, owners, problems);
    claim("shared", shared, owners, problems);
    for (var entry : modules.entrySet()) {
      String name = entry.getKey();
      if (entry.getValue().paths().isEmpty()) {
        problems.add("module " + name + " has no paths");
      }
      claim("module " + name, entry.getValue().paths(), owners, problems);
      for (String use : entry.getValue().uses()) {
        if (!modules.containsKey(use) || use.equals(name)) {
          problems.add("module " + name + " uses \"" + use + "\", which is not another module");
        }
      }
      entry.getValue().queries().forEach(q -> requireClean("module " + name, q, problems));
    }
    queries.forEach(q -> requireClean("queries", q, problems));
  }

  private static void claim(
      String owner, List<String> paths, Map<String, String> owners, List<String> problems) {
    for (String p : paths) {
      requireClean(owner, p, problems);
      String previous = owners.put(p, owner);
      if (previous != null) {
        problems.add("path \"" + p + "\" is given to both " + previous + " and " + owner);
      }
    }
  }

  private static void requireClean(String owner, String path, List<String> problems) {
    boolean clean =
        path.equals(".")
            || (!path.isEmpty()
                && !path.contains("\\")
                && List.of(path.split("/", -1)).stream()
                    .noneMatch(s -> s.isEmpty() || s.equals(".") || s.equals("..")));
    if (!clean) {
      problems.add(owner + ": path \"" + path + "\" is not a clean relative path");
    }
  }

  private static Map<String, Object> mapping(
      @Nullable Object value, String where, @Nullable Set<String> keys) {
    if (!(value instanceof Map<?, ?> map)) {
      throw new DeclarationException(FILE + ": " + where + " must be a mapping");
    }
    Map<String, Object> out = new TreeMap<>();
    for (var entry : map.entrySet()) {
      String key = String.valueOf(entry.getKey());
      if (keys != null && !keys.contains(key)) {
        throw new DeclarationException(FILE + ": " + where + " has an unknown key \"" + key + "\"");
      }
      out.put(key, entry.getValue());
    }
    return out;
  }

  private static List<String> strings(Map<String, Object> map, String key) {
    Object value = map.get(key);
    if (value == null) {
      return List.of();
    }
    if (!(value instanceof List<?> list) || !list.stream().allMatch(String.class::isInstance)) {
      throw new DeclarationException(FILE + ": " + key + " must be a list of strings");
    }
    return list.stream().map(String.class::cast).toList();
  }
}
