package io.logres.seroni.config;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * Resolved configuration: typed values for declared settings, and sections for instance
 * configuration. Values do not change after loading.
 *
 * <p>Sources, lowest to highest: the declaration's default; the application's defaults in code;
 * {@code .env}, then {@code .env.local}, when {@code APP_ENV} is {@code local} or {@code test};
 * environment variables (env-files contract, section 2).
 */
public final class Config {

  private final String environment;
  private final Map<String, Setting<?>> declared;
  private final Map<String, Object> values;
  private final Map<String, String> env;
  private final Map<String, String> modules;
  private final Map<String, String> origins;
  private final Set<String> fromLegacy;
  private final List<LegacyKeyUse> legacyUses;
  private final List<String> warnings;

  private Config(
      String environment,
      Map<String, Setting<?>> declared,
      Map<String, Object> values,
      Map<String, String> env,
      Map<String, String> modules,
      Map<String, String> origins,
      Set<String> fromLegacy,
      List<LegacyKeyUse> legacyUses,
      List<String> warnings) {
    this.environment = environment;
    this.declared = declared;
    this.values = values;
    this.env = env;
    this.modules = modules;
    this.origins = origins;
    this.fromLegacy = fromLegacy;
    this.legacyUses = legacyUses;
    this.warnings = warnings;
  }

  /** The outcome of {@link #load}. */
  public sealed interface Loaded permits Ok, Failed {}

  /**
   * Configuration loaded without problems.
   *
   * @param config the configuration
   */
  public record Ok(Config config) implements Loaded {}

  /**
   * Configuration with problems; all of them are listed.
   *
   * @param problems every problem found, never empty
   */
  public record Failed(List<ConfigProblem> problems) implements Loaded {
    /** Copies the list. */
    public Failed {
      problems = List.copyOf(problems);
    }
  }

  /**
   * A legacy key of a setting that a source gave (config-and-code contract, section 8a, item 7):
   * one per setting, however many sources used it. The application logs each as a warning at
   * start-up. It never carries the value.
   *
   * @param module the module that declared the setting
   * @param key the canonical key
   * @param legacyKey the spelling that was used
   * @param source the highest-precedence source that gave the legacy spelling: the file path, or
   *     {@code environment variable NAME}
   */
  public record LegacyKeyUse(String module, String key, String legacyKey, String source) {}

  /**
   * Loads and validates configuration, with no application defaults and no key rules.
   *
   * @param directory the configuration directory: where {@code .env} and {@code .env.local} are
   *     (the working directory, unless the application gives another)
   * @param env the process environment (injected so tests do not touch the real one)
   * @param declarations every declared setting, in registration order
   * @return the configuration, or every problem found
   */
  public static Loaded load(
      Path directory, Map<String, String> env, List<Declaration> declarations) {
    return load(directory, env, Map.of(), declarations, KeyRules.none());
  }

  /**
   * Loads and validates configuration, then applies the key rules (config-and-code contract,
   * section 5): a removed key given in a file or in the environment, and a name under a claimed
   * component that no module declares, are problems.
   *
   * @param directory the configuration directory
   * @param env the process environment (injected so tests do not touch the real one)
   * @param declarations every declared setting, in registration order
   * @param rules the removed keys and the claimed components
   * @return the configuration, or every problem found
   */
  public static Loaded load(
      Path directory, Map<String, String> env, List<Declaration> declarations, KeyRules rules) {
    return load(directory, env, Map.of(), declarations, rules);
  }

  /**
   * Loads and validates configuration (env-files contract). The sources, lowest to highest: the
   * declaration's default; the application's defaults; {@code .env} and {@code .env.local} in the
   * directory, read only when {@code APP_ENV} is {@code local} or {@code test}; the environment.
   *
   * @param directory the configuration directory
   * @param env the process environment (injected so tests do not touch the real one)
   * @param defaults the application's defaults in code, key to text (contract section 6)
   * @param declarations every declared setting, in registration order
   * @param rules the removed keys and the claimed components
   * @return the configuration, or every problem found
   */
  public static Loaded load(
      Path directory,
      Map<String, String> env,
      Map<String, String> defaults,
      List<Declaration> declarations,
      KeyRules rules) {
    String environment = env.get("APP_ENV");
    if (environment == null || environment.isBlank()) {
      environment = "local";
    }

    Loader loader = new Loader(directory, env, rules);
    loader.checkYamlFiles();
    loader.declare(declarations);
    loader.prepareRules();
    loader.applyDefaults(defaults);
    loader.readFile(Loader.FILE_ENV, true, environment);
    loader.readFile(Loader.FILE_ENV_LOCAL, false, environment);

    List<ConfigProblem> problems = loader.problems;
    loader.legacy.checkEnvironment(loader.accepted, env, problems);

    Map<String, Object> values = new LinkedHashMap<>();
    Map<String, String> origins = new LinkedHashMap<>();
    Set<String> fromLegacy = new HashSet<>();
    for (Declaration d : loader.accepted) {
      resolve(d.module(), d.setting(), loader, values, origins, fromLegacy, problems);
    }

    checkEnvironmentNames(loader.accepted, loader.legacy, problems);
    loader.checkRemovedInEnvironment();

    if (!problems.isEmpty()) {
      return new Failed(problems);
    }
    return new Ok(
        new Config(
            environment,
            loader.declared,
            values,
            Map.copyOf(env),
            loader.declaredBy,
            origins,
            fromLegacy,
            loader.legacy.uses(loader.accepted),
            List.copyOf(loader.warnings)));
  }

  /**
   * Fails when two different keys would read the same environment variable. Keys may contain
   * {@code _} and both {@code .} and {@code -} become {@code _}, so {@code a.b-c}, {@code a.b_c}
   * and {@code a.b.c} all read {@code A_B_C}: setting it would silently configure all of them.
   */
  private static void checkEnvironmentNames(
      List<Declaration> declarations, LegacyKeys legacy, List<ConfigProblem> problems) {
    Map<String, String[]> claimed = new LinkedHashMap<>();
    for (Declaration d : declarations) {
      String key = d.setting().key();
      claim(
          claimed,
          EnvNames.of(key),
          key,
          "declared by module '" + d.module() + "'",
          d.module(),
          problems);
      for (String legacyKey : legacy.of(key)) {
        claim(
            claimed,
            EnvNames.of(legacyKey),
            legacyKey,
            "a legacy key of '" + key + "', declared by module '" + d.module() + "'",
            d.module(),
            problems);
      }
    }
  }

  private static void claim(
      Map<String, String[]> claimed,
      String envName,
      String key,
      String label,
      @Nullable String module,
      List<ConfigProblem> problems) {
    String[] first = claimed.putIfAbsent(envName, new String[] {key, label});
    if (first != null && !first[0].equals(key)) {
      problems.add(
          new ConfigProblem(
              module,
              key,
              null,
              "reads environment variable "
                  + envName
                  + ", which key '"
                  + first[0]
                  + "' ("
                  + first[1]
                  + ") reads too; keys may contain '_' and both '.' and '-' become '_', so rename"
                  + " one of them"));
    }
  }

  private static <T> void resolve(
      String module,
      Setting<T> s,
      Loader loader,
      Map<String, Object> values,
      Map<String, String> origins,
      Set<String> fromLegacy,
      List<ConfigProblem> problems) {
    String envName = s.envName();
    Loader.@Nullable Found got = loader.find(s.key());
    @Nullable String raw = got == null ? null : got.text();
    @Nullable String source = got == null ? null : got.source();
    @Nullable String legacyKey = got == null ? null : got.legacyKey();
    if (raw != null) {
      try {
        T parsed = s.type().parse(raw);
        if (s.check() != null) {
          @Nullable String problem = s.check().apply(parsed);
          if (problem != null && !problem.isEmpty()) {
            problems.add(new ConfigProblem(module, s.key(), source, problem));
            return;
          }
        }
        values.put(s.key(), parsed);
        origins.put(s.key(), source);
        if (legacyKey != null) {
          fromLegacy.add(s.key());
        }
      } catch (ValueFormatException e) {
        String found = s.isSecret() ? "" : ", found '" + raw + "'";
        problems.add(
            new ConfigProblem(module, s.key(), source, "expected " + e.getMessage() + found));
      }
      return;
    }
    @Nullable T def = s.defaultValue();
    if (def != null) {
      if (s.check() != null) {
        @Nullable String problem = s.check().apply(def);
        if (problem != null && !problem.isEmpty()) {
          problems.add(new ConfigProblem(module, s.key(), "default", problem));
          return;
        }
      }
      values.put(s.key(), def);
      origins.put(s.key(), "default");
    } else if (s.required()) {
      problems.add(
          new ConfigProblem(
              module,
              s.key(),
              null,
              "missing required setting; set it in "
                  + (s.isSecret() ? Loader.FILE_ENV_LOCAL : Loader.FILE_ENV)
                  + " (local and test only) or as environment variable "
                  + envName));
    }
  }

  /**
   * The environment name.
   *
   * @return {@code APP_ENV}, default {@code local}
   */
  public String environment() {
    return environment;
  }

  /**
   * Reads a raw environment variable from the process environment given to {@link #load}. Intended
   * for standard external conventions (such as {@code OTEL_EXPORTER_OTLP_ENDPOINT}) that are not
   * framework settings.
   *
   * @param name exact environment variable name
   * @return the value when present and non-empty
   */
  public Optional<String> env(String name) {
    String v = env.get(name);
    return (v == null || v.isBlank()) ? Optional.empty() : Optional.of(v);
  }

  /**
   * Reads a declared setting that has a value (it is required or has a default, or a source
   * gave it one).
   *
   * @param <T> the Java type
   * @param setting the setting, exactly as declared
   * @return the value
   * @throws IllegalArgumentException if the setting was not declared
   * @throws IllegalStateException if the setting is optional and no source gave it a value
   */
  public <T> T get(Setting<T> setting) {
    Optional<T> v = find(setting);
    if (v.isEmpty()) {
      throw new IllegalStateException(
          "setting '" + setting.key() + "' has no value; it is optional, use find()");
    }
    return v.get();
  }

  /**
   * Reads a declared setting that may have no value.
   *
   * @param <T> the Java type
   * @param setting the setting, exactly as declared
   * @return the value, if any
   * @throws IllegalArgumentException if the setting was not declared
   */
  public <T> Optional<T> find(Setting<T> setting) {
    Setting<?> d = declared.get(setting.key());
    if (d == null || !d.equals(setting)) {
      throw new IllegalArgumentException(
          "setting '" + setting.key() + "' was not declared (or was declared differently)");
    }
    Object v = values.get(setting.key());
    return v == null ? Optional.empty() : Optional.of(setting.type().cast(v));
  }

  /**
   * What the configuration says about every declared setting, in declaration order: whether it has
   * a value, where the value came from, and the value itself unless it is a secret (see {@link
   * SettingStatus}). Safe to show to an administrator; it never carries a secret's text.
   *
   * @return one status per declared setting
   */
  public List<SettingStatus> statuses() {
    List<SettingStatus> out = new ArrayList<>();
    for (Setting<?> s : declared.values()) {
      Object value = values.get(s.key());
      String origin = value == null ? "not set" : origins.getOrDefault(s.key(), "default");
      out.add(
          SettingStatus.of(
              modules.getOrDefault(s.key(), ""), s, value, origin, fromLegacy.contains(s.key())));
    }
    return List.copyOf(out);
  }

  /**
   * The legacy keys that some source gave (config-and-code contract, section 8a, item 7): one per
   * setting, in declaration order. A setting counts when any source used its legacy spelling, even
   * when a higher-precedence source then overrides the value. Never carries a value.
   *
   * @return the uses; the application logs each as a warning
   */
  public List<LegacyKeyUse> legacyKeyUses() {
    return legacyUses;
  }

  /**
   * The start-up warnings of loading: each configuration file that is there but ignored because
   * {@code APP_ENV} is not {@code local} or {@code test}, and the names in a file that are not
   * settings (env-files contract, sections 2 and 5). They carry no value. The application logs
   * each as one warning.
   *
   * @return the warnings, in the order found
   */
  public List<String> warnings() {
    return warnings;
  }

  /**
   * Where the value of a setting came from, for a problem found after loading.
   *
   * @param setting the setting, exactly as declared
   * @return the file or environment variable that gave the value, or null when the default
   *     applies or there is no value
   */
  public @Nullable String sourceOf(Setting<?> setting) {
    String origin = origins.get(setting.key());
    return origin == null || origin.equals("default") ? null : origin;
  }

  @Override
  public String toString() {
    StringBuilder sb = new StringBuilder("Config[environment=").append(environment);
    for (Map.Entry<String, Object> e : values.entrySet()) {
      sb.append(", ").append(e.getKey()).append('=');
      Setting<?> s = declared.get(e.getKey());
      sb.append(s != null && s.isSecret() ? "Secret[****]" : e.getValue());
    }
    return sb.append(']').toString();
  }
}
