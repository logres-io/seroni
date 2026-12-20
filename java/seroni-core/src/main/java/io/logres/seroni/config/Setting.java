package io.logres.seroni.config;

import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.function.Function;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * A declared setting: key, type, kind, default, whether it is required, a description, and an
 * optional value check.
 *
 * <p>A module declares each setting once, during {@code register}, and keeps the value to read it
 * after start-up with {@link Config#get(Setting)}.
 *
 * @param <T> the Java type of the value
 * @param key dotted lowercase key
 * @param type how values are parsed; also decides whether the setting is a secret
 * @param defaultValue the default, or null for none; never set on a secret
 * @param required whether start-up fails when no source gives a value (a default is a value)
 * @param description text for tooling
 * @param check optional validator returning an error message when invalid, or null/empty when valid
 * @param legacyKeys other spellings of the key that are still read (config-and-code contract,
 *     section 8a); empty for most settings
 */
public record Setting<T>(
    String key,
    SettingType<T> type,
    @Nullable T defaultValue,
    boolean required,
    String description,
    @Nullable Function<T, @Nullable String> check,
    List<String> legacyKeys) {

  private static final Pattern KEY = Pattern.compile("[a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)*");

  /** Backwards-compatible constructor without a value check. */
  public Setting(
      String key, SettingType<T> type, @Nullable T defaultValue, boolean required, String description) {
    this(key, type, defaultValue, required, description, null, List.of());
  }

  /** Constructor without legacy keys. */
  public Setting(
      String key,
      SettingType<T> type,
      @Nullable T defaultValue,
      boolean required,
      String description,
      @Nullable Function<T, @Nullable String> check) {
    this(key, type, defaultValue, required, description, check, List.of());
  }

  /** Validates the key and the secret rule. */
  public Setting {
    if (!KEY.matcher(key).matches()) {
      throw new IllegalArgumentException(
          "setting key '" + key + "' must match [a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)*");
    }
    if (type.isSecret() && defaultValue != null) {
      throw new IllegalArgumentException("secret setting '" + key + "' cannot have a default");
    }
    for (String legacy : legacyKeys) {
      if (!KEY.matcher(legacy).matches()) {
        throw new IllegalArgumentException(
            "legacy key '"
                + legacy
                + "' of '"
                + key
                + "' must match [a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)*");
      }
    }
    legacyKeys = List.copyOf(legacyKeys);
  }

  private static <T> Setting<T> of(String key, SettingType<T> type) {
    return new Setting<>(key, type, null, false, "", null, List.of());
  }

  /**
   * A string setting.
   *
   * @param key the key
   * @return the declaration, optional and without default
   */
  public static Setting<String> string(String key) {
    return of(key, SettingType.STRING);
  }

  /**
   * An integer setting.
   *
   * @param key the key
   * @return the declaration, optional and without default
   */
  public static Setting<Integer> integer(String key) {
    return of(key, SettingType.INTEGER);
  }

  /**
   * A long setting.
   *
   * @param key the key
   * @return the declaration, optional and without default
   */
  public static Setting<Long> longValue(String key) {
    return of(key, SettingType.LONG);
  }

  /**
   * A boolean setting.
   *
   * @param key the key
   * @return the declaration, optional and without default
   */
  public static Setting<Boolean> bool(String key) {
    return of(key, SettingType.BOOLEAN);
  }

  /**
   * A duration setting.
   *
   * @param key the key
   * @return the declaration, optional and without default
   */
  public static Setting<Duration> duration(String key) {
    return of(key, SettingType.DURATION);
  }

  /**
   * A URI setting.
   *
   * @param key the key
   * @return the declaration, optional and without default
   */
  public static Setting<URI> uri(String key) {
    return of(key, SettingType.URI);
  }

  /**
   * A string list setting.
   *
   * @param key the key
   * @return the declaration, optional and without default
   */
  public static Setting<List<String>> stringList(String key) {
    return of(key, SettingType.STRING_LIST);
  }

  /**
   * An enum setting.
   *
   * @param <E> the enum type
   * @param key the key
   * @param values the enum's constants, for example {@code Mode.values()}
   * @return the declaration, optional and without default
   */
  public static <E extends Enum<E>> Setting<E> enumOf(String key, List<E> values) {
    return of(key, new SettingType.EnumType<>(values));
  }

  /**
   * A secret setting. It never has a default.
   *
   * @param key the key
   * @return the declaration, optional
   */
  public static Setting<Secret> secret(String key) {
    return of(key, SettingType.SECRET);
  }

  /**
   * Marks the setting required.
   *
   * @return a copy that fails start-up when no source gives a value
   */
  public Setting<T> asRequired() {
    return new Setting<>(key, type, defaultValue, true, description, check, legacyKeys);
  }

  /**
   * Gives the setting a default.
   *
   * @param value the default
   * @return a copy with that default
   * @throws IllegalArgumentException for a secret
   */
  public Setting<T> withDefault(T value) {
    return new Setting<>(key, type, value, required, description, check, legacyKeys);
  }

  /**
   * Sets the description.
   *
   * @param text text for tooling
   * @return a copy with that description
   */
  public Setting<T> describedAs(String text) {
    return new Setting<>(key, type, defaultValue, required, text, check, legacyKeys);
  }

  /**
   * Attaches a validation check run on the resolved value during configuration loading. Return
   * {@code null} or an empty string when acceptable, or a message describing what is wrong.
   *
   * @param validator the value check
   * @return a copy with that check
   */
  public Setting<T> checked(Function<T, @Nullable String> validator) {
    Objects.requireNonNull(validator, "validator");
    return new Setting<>(key, type, defaultValue, required, description, validator, legacyKeys);
  }

  /**
   * Also reads the setting under an older key (config-and-code contract, section 8a). In each
   * source (every file layer, the environment) a value found under the legacy key is the value of
   * the canonical key in that source; a source that gives both spellings fails start-up; a legacy
   * key that is used is one {@code WARN} at start-up. The environment variable of the legacy key is
   * derived from it by the rule of {@link #envName()}. May be called more than once.
   *
   * @param legacyKey the older key, with the grammar of a key; it must not be the key of any
   *     setting or a legacy key of another (found at start-up)
   * @return a copy that is also read under that key
   * @throws IllegalArgumentException when the key does not have the grammar of a key
   */
  public Setting<T> withLegacyKey(String legacyKey) {
    Objects.requireNonNull(legacyKey, "legacyKey");
    List<String> all = new ArrayList<>(legacyKeys);
    all.add(legacyKey);
    return new Setting<>(key, type, defaultValue, required, description, check, all);
  }

  /**
   * Returns a check for {@link #checked} requiring a comparable value to lie in {@code [lo, hi]}.
   *
   * @param <T> a comparable type (such as {@link Integer}, {@link Long}, {@link Duration})
   * @param lo lower bound (inclusive)
   * @param hi upper bound (inclusive)
   * @return the range check
   */
  public static <T extends Comparable<T>> Function<T, @Nullable String> between(T lo, T hi) {
    Objects.requireNonNull(lo, "lo");
    Objects.requireNonNull(hi, "hi");
    return value -> {
      if (value.compareTo(lo) < 0 || value.compareTo(hi) > 0) {
        return "must be between " + lo + " and " + hi + ", was " + value;
      }
      return null;
    };
  }

  /**
   * Whether this is a secret.
   *
   * @return true when the type is the secret type
   */
  public boolean isSecret() {
    return type.isSecret();
  }

  /**
   * The environment variable that overrides this setting.
   *
   * @return the key uppercased with {@code .} and {@code -} replaced by {@code _}
   */
  public String envName() {
    return EnvNames.of(key);
  }

  /**
   * The environment variables of the legacy keys.
   *
   * @return one per legacy key, in the order the keys were added
   */
  public List<String> legacyEnvNames() {
    return legacyKeys.stream().map(EnvNames::of).toList();
  }
}
