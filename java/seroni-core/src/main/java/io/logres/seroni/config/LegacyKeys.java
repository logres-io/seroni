package io.logres.seroni.config;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * The legacy keys of the declared settings and what the sources gave under them (config-and-code
 * contract, section 8a): registers them, records the spellings the sources used, and finds the
 * settings given under two spellings in the environment.
 */
final class LegacyKeys {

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

  /** Records a legacy spelling that a source gave, lowest-precedence source first. */
  void recordUse(String canonical, String legacyKey, String source) {
    used.computeIfAbsent(canonical, k -> new ArrayList<>()).add(new Given(legacyKey, source));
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

  static String quoted(List<String> keys) {
    return String.join(" and ", keys.stream().map(k -> "'" + k + "'").toList());
  }
}
