package io.logres.seroni.config;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * The legacy keys of the declared settings and what the sources gave under them (config-and-code
 * contract, section 8a): registers them, reads each source on its own, and finds the settings
 * given under two spellings.
 */
final class LegacyKeys {

  /** One file, read on its own. */
  record Layer(String source, Map<String, Sources.Leaf> leaves) {}

  /** A legacy spelling that a source gave. */
  private record Given(String legacyKey, String source) {}

  /** Canonical key to its registered legacy keys. */
  private final Map<String, List<String>> of = new LinkedHashMap<>();

  /** Legacy key to its canonical key. */
  private final Map<String, String> owner = new LinkedHashMap<>();

  /** Legacy key to the module that declared it. */
  private final Map<String, String> moduleOf = new LinkedHashMap<>();

  /** Canonical key to the legacy spellings given, lowest-precedence source first. */
  private final Map<String, List<Given>> used = new LinkedHashMap<>();

  /**
   * Registers the legacy keys of one declared setting, or reports the ones that are the canonical
   * key or a legacy key of any setting (item 2). Call after every canonical key is known.
   */
  void declare(Declaration d, Map<String, String> declaredBy, List<ConfigProblem> problems) {
    Setting<?> s = d.setting();
    for (String legacy : s.legacyKeys()) {
      String message = null;
      if (legacy.equals(s.key())) {
        message = "declares itself as its legacy key";
      } else if (declaredBy.containsKey(legacy)) {
        message =
            "legacy key '"
                + legacy
                + "' is the key of a setting declared by module '"
                + declaredBy.get(legacy)
                + "'";
      } else if (owner.containsKey(legacy)) {
        message =
            "legacy key '"
                + legacy
                + "' is already a legacy key of '"
                + owner.get(legacy)
                + "' (module '"
                + moduleOf.get(legacy)
                + "')";
      }
      if (message != null) {
        problems.add(new ConfigProblem(d.module(), s.key(), null, message));
        continue;
      }
      of.computeIfAbsent(s.key(), k -> new ArrayList<>()).add(legacy);
      owner.put(legacy, s.key());
      moduleOf.put(legacy, d.module());
    }
  }

  /** The registered legacy keys of a canonical key. */
  List<String> of(String key) {
    return of.getOrDefault(key, List.of());
  }

  /** Every registered legacy key, with the module that declared it. */
  Map<String, String> declaredLegacy() {
    return Map.copyOf(moduleOf);
  }

  /**
   * Merges the files into one set, lowest precedence first. Each file is read on its own (item
   * 4): a value under a legacy key becomes the value of the canonical key in that file, and a file
   * that gives two spellings of one setting is a problem (item 6). A null never hides a value from
   * an earlier file.
   */
  void mergeLayers(
      List<Layer> layers,
      Map<String, Sources.Leaf> into,
      Map<String, String> declaredBy,
      List<ConfigProblem> problems) {
    for (Layer layer : layers) {
      Map<String, List<String>> given = new LinkedHashMap<>();
      for (Map.Entry<String, Sources.Leaf> e : layer.leaves().entrySet()) {
        String canonical = owner.getOrDefault(e.getKey(), e.getKey());
        if (of.containsKey(canonical) && e.getValue().value() != null) {
          given.computeIfAbsent(canonical, k -> new ArrayList<>()).add(e.getKey());
        }
      }
      Map<String, Boolean> clash = new LinkedHashMap<>();
      for (Map.Entry<String, List<String>> e : given.entrySet()) {
        if (e.getValue().size() > 1) {
          clash.put(e.getKey(), true);
          problems.add(
              new ConfigProblem(
                  declaredBy.get(e.getKey()),
                  e.getKey(),
                  layer.source(),
                  "given under more than one spelling: "
                      + quoted(e.getValue())
                      + "; give it once, as '"
                      + e.getKey()
                      + "'"));
        }
      }
      for (Map.Entry<String, Sources.Leaf> e : layer.leaves().entrySet()) {
        String key = e.getKey();
        Sources.Leaf leaf = e.getValue();
        String canonical = owner.get(key);
        if (canonical != null) {
          if (leaf.value() == null || clash.containsKey(canonical)) {
            continue; // a null legacy key says nothing; a clash is already reported
          }
          used.computeIfAbsent(canonical, k -> new ArrayList<>()).add(new Given(key, leaf.source()));
          leaf = new Sources.Leaf(leaf.value(), leaf.source(), key);
          key = canonical;
        }
        if (leaf.value() == null && into.containsKey(key)) {
          continue;
        }
        into.put(key, leaf);
      }
    }
  }

  /**
   * Reports the settings whose canonical and legacy environment variables are set together (item
   * 6), and records the legacy variables that are set.
   */
  void checkEnvironment(
      List<Declaration> accepted, Map<String, String> env, List<ConfigProblem> problems) {
    for (Declaration d : accepted) {
      Setting<?> s = d.setting();
      List<String> legacy = of(s.key());
      if (legacy.isEmpty()) {
        continue;
      }
      List<String> keys = new ArrayList<>();
      List<String> names = new ArrayList<>();
      if (env.containsKey(s.envName())) {
        keys.add(s.key());
        names.add(s.envName());
      }
      for (String lk : legacy) {
        String name = EnvNames.of(lk);
        if (env.containsKey(name)) {
          keys.add(lk);
          names.add(name);
          used.computeIfAbsent(s.key(), k -> new ArrayList<>())
              .add(new Given(lk, "environment variable " + name));
        }
      }
      if (keys.size() > 1) {
        problems.add(
            new ConfigProblem(
                d.module(),
                s.key(),
                "environment",
                "given under more than one spelling: environment variables "
                    + String.join(" and ", names)
                    + " (keys "
                    + quoted(keys)
                    + "); set only '"
                    + s.key()
                    + "'"));
      }
    }
  }

  /** The legacy keys that were used, one per setting in declaration order, naming the winning source. */
  List<Config.LegacyKeyUse> uses(List<Declaration> accepted) {
    List<Config.LegacyKeyUse> out = new ArrayList<>();
    for (Declaration d : accepted) {
      List<Given> list = used.get(d.setting().key());
      if (list == null || list.isEmpty()) {
        continue;
      }
      Given last = list.get(list.size() - 1);
      out.add(new Config.LegacyKeyUse(d.module(), d.setting().key(), last.legacyKey(), last.source()));
    }
    return out;
  }

  static String sourceText(@Nullable String legacyKey, String source) {
    return legacyKey == null ? source : source + " (legacy key " + legacyKey + ")";
  }

  private static String quoted(List<String> keys) {
    return String.join(" and ", keys.stream().map(k -> "'" + k + "'").toList());
  }
}
