package io.logres.seroni.config;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.regex.Pattern;
import java.util.stream.Stream;
import org.jspecify.annotations.Nullable;

/**
 * One load of configuration: the declaration's default, the application's defaults, {@code .env},
 * {@code .env.local} and the environment (env-files contract, sections 2 to 8). Package-private;
 * {@link Config#load} is the entry.
 */
final class Loader {

  static final String FILE_ENV = ".env";
  static final String FILE_ENV_LOCAL = ".env.local";

  /** The source text of the application's defaults. */
  static final String SOURCE_DEFAULTS = "application defaults";

  private static final String GUIDE = " (see /framework/core/config/#migrating-older-configuration)";
  private static final Pattern COMPONENT = Pattern.compile("[a-z][a-z0-9_-]*");

  private final Path directory;
  private final Map<String, String> env;
  private final KeyRules rules;
  final List<ConfigProblem> problems = new ArrayList<>();
  final List<String> warnings = new ArrayList<>();

  /** The accepted declarations. */
  final List<Declaration> accepted = new ArrayList<>();

  final Map<String, Setting<?>> declared = new LinkedHashMap<>();
  final Map<String, String> declaredBy = new LinkedHashMap<>();
  final LegacyKeys legacy = new LegacyKeys();

  /** The environment variable of a declared key or of one of its legacy keys, to the key it gives. */
  private final Map<String, EnvOwner> envKeys = new LinkedHashMap<>();

  /** The components a name in a file may be under: prefix (without its "_") to module, sorted. */
  private final TreeMap<String, String> components = new TreeMap<>();

  /** What the application's defaults and the files gave, the highest source last read winning. */
  private final Map<String, Given> given = new LinkedHashMap<>();

  private record EnvOwner(String key, @Nullable String legacyKey) {}

  private record Given(String text, String source, @Nullable String legacyKey) {}

  Loader(Path directory, Map<String, String> env, KeyRules rules) {
    this.directory = directory;
    this.env = env;
    this.rules = rules;
  }

  /** The value text found for a key, the source it came from and the legacy key that gave it. */
  record Found(String text, String source, @Nullable String legacyKey) {}

  // ---- declarations -----------------------------------------------------------------------

  void declare(List<Declaration> declarations) {
    for (Declaration d : declarations) {
      Setting<?> s = d.setting();
      String earlier = declaredBy.get(s.key());
      if (earlier != null) {
        problems.add(
            new ConfigProblem(
                d.module(), s.key(), null, "declared twice (first by module '" + earlier + "')"));
        continue;
      }
      declared.put(s.key(), s);
      declaredBy.put(s.key(), d.module());
      accepted.add(d);
    }
    for (Declaration d : accepted) {
      legacy.declare(d, declaredBy, problems);
    }
    for (Declaration d : accepted) {
      String key = d.setting().key();
      envKeys.putIfAbsent(EnvNames.of(key), new EnvOwner(key, null));
      for (String lk : legacy.of(key)) {
        envKeys.putIfAbsent(EnvNames.of(lk), new EnvOwner(key, lk));
      }
    }
  }

  // ---- YAML files -------------------------------------------------------------------------

  /**
   * Fails when the configuration directory, or {@code config/}, holds a file of the YAML
   * configuration that is no longer read (env-files contract, section 8).
   */
  void checkYamlFiles() {
    Set<Path> seenDirs = new HashSet<>();
    for (Path dir : List.of(directory, directory.resolve("config"), Path.of("config"))) {
      if (!seenDirs.add(dir.toAbsolutePath().normalize())) {
        continue;
      }
      List<String> names = new ArrayList<>();
      try (Stream<Path> list = Files.list(dir.toString().isEmpty() ? Path.of(".") : dir)) {
        list.forEach(p -> names.add(p.getFileName().toString()));
      } catch (IOException | RuntimeException e) {
        continue;
      }
      Collections.sort(names);
      for (String name : names) {
        boolean yaml =
            name.equals("application.yaml")
                || name.equals("secrets.local.yaml")
                || (name.startsWith("application-") && name.endsWith(".yaml"));
        Path path = dir.resolve(name);
        if (yaml && Files.isRegularFile(path)) {
          problems.add(
              new ConfigProblem(
                  null,
                  null,
                  null,
                  path
                      + " is no longer read: move its values to .env, the defaults of the application, or"
                      + " the deployment's environment (`seroni config from-yaml` converts it)"));
        }
      }
    }
  }

  // ---- the rules, and the components a name may be under ------------------------------------

  void prepareRules() {
    Map<String, String> prefixes = new LinkedHashMap<>();
    for (Map.Entry<String, String> e : declaredBy.entrySet()) {
      String first = e.getKey().split("\\.", 2)[0];
      String p = EnvNames.of(first);
      String module = prefixes.get(p);
      if (module == null || e.getValue().compareTo(module) < 0) {
        prefixes.put(p, e.getValue());
      }
    }
    Map<String, String> claimedBy = new LinkedHashMap<>();
    for (ComponentClaim claim : rules.claims()) {
      if (!COMPONENT.matcher(claim.component()).matches()) {
        problems.add(
            new ConfigProblem(
                claim.module(),
                claim.component(),
                null,
                "a claimed component must match [a-z][a-z0-9_-]*"));
        continue;
      }
      String earlier = claimedBy.putIfAbsent(claim.component(), claim.module());
      if (earlier != null) {
        problems.add(
            new ConfigProblem(
                claim.module(),
                claim.component(),
                null,
                "component '" + claim.component() + "' is already claimed by module '" + earlier + "'"));
        continue;
      }
      prefixes.put(EnvNames.of(claim.component()), claim.module());
    }
    Map<String, String> legacyClaimedBy = new LinkedHashMap<>();
    for (ComponentClaim claim : rules.legacyClaims()) {
      if (!COMPONENT.matcher(claim.component()).matches()) {
        problems.add(
            new ConfigProblem(
                claim.module(),
                claim.component(),
                null,
                "a claimed legacy component must match [a-z][a-z0-9_-]*"));
        continue;
      }
      String claimed = claimedBy.get(claim.component());
      if (claimed != null) {
        problems.add(
            new ConfigProblem(
                claim.module(),
                claim.component(),
                null,
                "legacy component '" + claim.component() + "' is a component claimed by module '" + claimed + "'"));
        continue;
      }
      String earlier = legacyClaimedBy.putIfAbsent(claim.component(), claim.module());
      if (earlier != null) {
        problems.add(
            new ConfigProblem(
                claim.module(),
                claim.component(),
                null,
                "legacy component '" + claim.component() + "' is already claimed by module '" + earlier + "'"));
        continue;
      }
      prefixes.put(EnvNames.of(claim.component()), claim.module());
    }
    components.putAll(prefixes);
  }

  // ---- the application's defaults ---------------------------------------------------------

  /**
   * Takes the application's defaults (section 6): a default for a key no module declares, or for a
   * secret, is a problem.
   */
  void applyDefaults(Map<String, String> defaults) {
    for (Map.Entry<String, String> entry : new TreeMap<>(defaults).entrySet()) {
      String key = entry.getKey();
      Setting<?> s = declared.get(key);
      if (s == null) {
        RemovedKey removed = removedMatch(key);
        if (removed != null) {
          problems.add(movedTo(removed, key, SOURCE_DEFAULTS));
        } else {
          problems.add(new ConfigProblem(null, key, SOURCE_DEFAULTS, "unknown key: no module declares it"));
        }
      } else if (s.isSecret()) {
        problems.add(
            new ConfigProblem(
                declaredBy.get(key),
                key,
                SOURCE_DEFAULTS,
                "secret setting '" + key + "' cannot have a default"));
      } else {
        given.put(key, new Given(entry.getValue(), SOURCE_DEFAULTS, null));
      }
    }
  }

  // ---- the files --------------------------------------------------------------------------

  /**
   * Reads one of the files, when it is there. Outside local and test it is ignored, with a warning
   * that names it (section 2). {@code committed} says the file is {@code .env}, which holds no
   * secret (section 5, rule 4).
   */
  void readFile(String name, boolean committed, String environment) {
    Path path = directory.resolve(name);
    String shown = path.toString();
    if (!Files.isRegularFile(path)) {
      return;
    }
    if (!environment.equals("local") && !environment.equals("test")) {
      warnings.add(
          shown
              + " is ignored: APP_ENV is '"
              + environment
              + "', and the configuration files are read only when it is local or test");
      return;
    }
    byte[] data;
    try {
      data = Files.readAllBytes(path);
    } catch (IOException e) {
      problems.add(new ConfigProblem(null, null, shown, "cannot read file: " + e.getMessage()));
      return;
    }
    String text;
    try {
      text =
          StandardCharsets.UTF_8
              .newDecoder()
              .onMalformedInput(CodingErrorAction.REPORT)
              .onUnmappableCharacter(CodingErrorAction.REPORT)
              .decode(ByteBuffer.wrap(data))
              .toString();
    } catch (CharacterCodingException e) {
      problems.add(new ConfigProblem(null, null, shown, "is not valid UTF-8 text"));
      return;
    }
    Dotenv.Result parsed = Dotenv.parse(text);
    for (Dotenv.Failure f : parsed.failures()) {
      problems.add(new ConfigProblem(null, null, shown, failureText(f)));
    }
    readNames(shown, committed, parsed.entries());
  }

  private static String failureText(Dotenv.Failure f) {
    String at = "line " + f.line() + ": ";
    return switch (f.kind()) {
      case Dotenv.BAD_NAME ->
          f.name().isEmpty()
              ? at + "no name before '='; names match [A-Z_][A-Z0-9_]*"
              : at + "'" + f.name() + "' is not a name; names match [A-Z_][A-Z0-9_]*";
      case Dotenv.NO_EQUALS -> at + "expected NAME=value";
      case Dotenv.UNQUOTED_COMMENT ->
          at
              + f.name()
              + ": a '#' in an unquoted value; quote the value, or put the comment on a line of its own";
      case Dotenv.UNCLOSED_QUOTE ->
          at + f.name() + ": the closing quote is missing; a quoted value ends on the line it starts on";
      case Dotenv.BAD_ESCAPE ->
          at
              + f.name()
              + ": unknown escape in a double-quoted value; only \\\\, \\\" and \\n are escapes";
      case Dotenv.AFTER_QUOTE ->
          at
              + f.name()
              + ": text after the closing quote; only blanks or a comment may follow it";
      case Dotenv.DUPLICATE ->
          at + f.name() + ": given twice in this file (first at line " + f.first() + ")";
      default -> at + "bad line";
    };
  }

  /**
   * Reads the entries of one file (section 5): a name that is the environment variable of a
   * declared setting, or of one of its legacy keys, gives its value; the others fail or are ignored
   * with one warning.
   */
  private void readNames(String path, boolean committed, List<Dotenv.Entry> entries) {
    record Value(String key, @Nullable String legacyKey, String text) {}
    List<Value> values = new ArrayList<>();
    List<String> order = new ArrayList<>();
    Map<String, List<String>> spellings = new LinkedHashMap<>();
    List<String> ignored = new ArrayList<>();
    for (Dotenv.Entry e : entries) {
      String at = "line " + e.line() + ": " + e.name() + ": ";
      if (e.name().equals("APP_ENV")) {
        problems.add(
            new ConfigProblem(
                null,
                null,
                path,
                at + "APP_ENV decides whether this file is read, so it is read from the environment only"));
        continue;
      }
      EnvOwner owner = envKeys.get(e.name());
      if (owner == null) {
        if (!rejectName(path, e)) {
          ignored.add(e.name());
        }
        continue;
      }
      Setting<?> s = declared.get(owner.key());
      if (committed && s != null && s.isSecret() && !e.value().isEmpty()) {
        problems.add(
            new ConfigProblem(
                declaredBy.get(owner.key()),
                owner.key(),
                path,
                at
                    + "a secret is not given in this file, which is committed; put it in "
                    + FILE_ENV_LOCAL
                    + " or the environment"));
        continue;
      }
      String spelling = owner.legacyKey() != null ? owner.legacyKey() : owner.key();
      spellings.computeIfAbsent(owner.key(), k -> new ArrayList<>()).add(spelling);
      if (!order.contains(owner.key())) {
        order.add(owner.key());
      }
      values.add(new Value(owner.key(), owner.legacyKey(), e.value()));
    }
    Set<String> clash = new HashSet<>();
    for (String key : order) {
      List<String> list = spellings.getOrDefault(key, List.of());
      if (list.size() > 1) {
        clash.add(key);
        problems.add(
            new ConfigProblem(
                declaredBy.get(key),
                key,
                path,
                "given under more than one spelling: "
                    + LegacyKeys.quoted(list)
                    + "; give it once, as '"
                    + key
                    + "'"));
      }
    }
    for (Value v : values) {
      if (v.legacyKey() != null) {
        if (clash.contains(v.key())) {
          continue; // already reported
        }
        legacy.recordUse(v.key(), v.legacyKey(), path);
      }
      given.put(v.key(), new Given(v.text(), path, v.legacyKey()));
    }
    if (!ignored.isEmpty()) {
      warnings.add(
          path
              + ": these names are not settings and are not passed to the environment, so they are"
              + " ignored: "
              + String.join(", ", ignored));
    }
  }

  /**
   * Reports a name that is no declared setting when it is a removed key's or lies under a
   * component, and says whether it did.
   */
  private boolean rejectName(String path, Dotenv.Entry e) {
    String at = "line " + e.line() + ": " + e.name() + ": ";
    RemovedKey removed = removedNameMatch(e.name());
    if (removed != null) {
      problems.add(
          new ConfigProblem(
              removed.module(), null, path, at + "moved to code: " + removed.movedTo() + GUIDE));
      return true;
    }
    List<String> under = new ArrayList<>();
    for (String prefix : components.keySet()) {
      if (e.name().startsWith(prefix + "_")) {
        under.add(prefix);
      }
    }
    if (under.isEmpty()) {
      return false;
    }
    List<String> pool = new ArrayList<>();
    for (String name : envKeys.keySet()) {
      for (String prefix : under) {
        if (name.startsWith(prefix + "_")) {
          pool.add(name);
          break;
        }
      }
    }
    String first = under.get(0);
    String message = at + "not a setting; no setting is declared under " + first + "_";
    List<String> closest = closestNames(e.name(), pool);
    if (!closest.isEmpty()) {
      message = at + "unknown setting; the closest declared names are " + String.join(", ", closest);
    }
    problems.add(new ConfigProblem(components.get(first), null, path, message));
    return true;
  }

  /** Up to three of the names nearest to {@code name}, nearest first. */
  private static List<String> closestNames(String name, List<String> pool) {
    List<String> sorted = new ArrayList<>(pool);
    Collections.sort(sorted);
    sorted.sort(java.util.Comparator.comparingInt(n -> editDistance(name, n)));
    return sorted.subList(0, Math.min(3, sorted.size()));
  }

  /** The Levenshtein distance of two names. */
  private static int editDistance(String a, String b) {
    int[] prev = new int[b.length() + 1];
    for (int j = 0; j < prev.length; j++) {
      prev[j] = j;
    }
    for (int i = 1; i <= a.length(); i++) {
      int[] cur = new int[b.length() + 1];
      cur[0] = i;
      for (int j = 1; j <= b.length(); j++) {
        int cost = a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1;
        cur[j] = Math.min(Math.min(prev[j] + 1, cur[j - 1] + 1), prev[j - 1] + cost);
      }
      prev = cur;
    }
    return prev[b.length()];
  }

  // ---- removed keys -----------------------------------------------------------------------

  private @Nullable RemovedKey removedMatch(String key) {
    for (RemovedKey r : rules.removed()) {
      if (r.matches(key)) {
        return r;
      }
    }
    return null;
  }

  /**
   * The first removed key the environment variable name of a file matches: its segments in the
   * environment form, {@code *} for any text, then nothing or {@code _} and more.
   */
  private @Nullable RemovedKey removedNameMatch(String name) {
    for (RemovedKey r : rules.removed()) {
      List<String> parts = new ArrayList<>();
      for (String segment : r.segments()) {
        parts.add(segment.equals("*") ? "[A-Z0-9_]+" : Pattern.quote(EnvNames.of(segment)));
      }
      if (Pattern.matches(String.join("_", parts) + "(_[A-Z0-9_]*)?", name)) {
        return r;
      }
    }
    return null;
  }

  private static ConfigProblem movedTo(RemovedKey removed, String key, String source) {
    return new ConfigProblem(removed.module(), key, source, "moved to code: " + removed.movedTo() + GUIDE);
  }

  /**
   * Fails for the environment variables derived from removed patterns of two or more segments, each
   * {@code *} replaced by the names found at that position in the declared keys (the instances named
   * in code). The environment is never scanned.
   */
  void checkRemovedInEnvironment() {
    List<String> keys = new ArrayList<>(declaredBy.keySet());
    Collections.sort(keys);
    for (RemovedKey r : rules.removed()) {
      if (r.segments().size() < 2) {
        continue;
      }
      for (String key : expand(r.segments(), keys)) {
        if (declaredBy.containsKey(key)) {
          continue;
        }
        String name = EnvNames.of(key);
        if (env.get(name) != null) {
          problems.add(movedTo(r, key, "environment variable " + name));
        }
      }
    }
  }

  /** Every key the pattern names, each {@code *} replaced by a name found there in the keys. */
  private static List<String> expand(List<String> pattern, List<String> keys) {
    List<String> prefixes = new ArrayList<>();
    prefixes.add("");
    for (String segment : pattern) {
      List<String> next = new ArrayList<>();
      for (String prefix : prefixes) {
        if (!segment.equals("*")) {
          next.add(prefix.isEmpty() ? segment : prefix + "." + segment);
          continue;
        }
        String head = prefix + ".";
        List<String> names = new ArrayList<>();
        for (String k : keys) {
          if (k.startsWith(head)) {
            String rest = k.substring(head.length());
            int dot = rest.indexOf('.');
            String name = dot < 0 ? rest : rest.substring(0, dot);
            if (!names.contains(name)) {
              names.add(name);
            }
          }
        }
        for (String name : names) {
          next.add(head + name);
        }
      }
      prefixes = next;
    }
    return prefixes;
  }

  // ---- lookup -----------------------------------------------------------------------------

  /**
   * The raw value text of a key: the environment variable derived from the key, else that of one of
   * its legacy keys, else what a file or the application's defaults gave.
   */
  @Nullable Found find(String key) {
    String name = EnvNames.of(key);
    String fromEnv = env.get(name);
    if (fromEnv != null) {
      return new Found(fromEnv, "environment variable " + name, null);
    }
    for (String lk : legacy.of(key)) {
      String v = env.get(EnvNames.of(lk));
      if (v != null) {
        return new Found(v, LegacyKeys.sourceText(lk, "environment variable " + EnvNames.of(lk)), lk);
      }
    }
    Given g = given.get(key);
    if (g != null) {
      return new Found(g.text(), LegacyKeys.sourceText(g.legacyKey(), g.source()), g.legacyKey());
    }
    return null;
  }
}
