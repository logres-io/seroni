package io.logres.seroni.flags;

import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * Type-erased, immutable code declaration of one feature flag (flags contract section 2).
 *
 * <p>Value types are strictly {@link ValueType#BOOL} and closed {@link ValueType#ENUM} (owner
 * ruling 2026-12-01).
 *
 * @param key unique flag key matching {@code ^[a-z][a-z0-9._-]{0,99}$}
 * @param valueType BOOL or ENUM
 * @param allowedValues closed variant set for ENUM (empty for BOOL)
 * @param defaultBool default value when valueType is BOOL
 * @param defaultEnum default variant when valueType is ENUM
 * @param description optional human-readable description (at most 500 characters)
 * @param lifecycle expected lifetime of the flag
 * @param governance who may mutate client overrides (default OPERATORS_ONLY)
 * @param exposeToClient whether included in server-evaluated client/mobile bootstrap snapshots
 * @param reviewAfter optional ISO-8601 date ({@code YYYY-MM-DD}) for cleanup review
 */
public record FlagDefinition(
    String key,
    ValueType valueType,
    List<String> allowedValues,
    boolean defaultBool,
    String defaultEnum,
    String description,
    Lifecycle lifecycle,
    Governance governance,
    boolean exposeToClient,
    @Nullable String reviewAfter) {

  /** Maximum allowed description length. */
  public static final int MAX_DESCRIPTION_LENGTH = 500;

  private static final Pattern KEY_PATTERN = Pattern.compile("^[a-z][a-z0-9._-]{0,99}$");
  private static final Pattern ENUM_VALUE_PATTERN = Pattern.compile("^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$");

  /** Constrained value kinds (BOOL and closed ENUM only). */
  public enum ValueType {
    BOOL,
    ENUM;

    public static @Nullable ValueType parse(String raw) {
      return switch (raw) {
        case "BOOL" -> BOOL;
        case "ENUM" -> ENUM;
        default -> null;
      };
    }
  }

  /** Expected lifetime of a flag. */
  public enum Lifecycle {
    RELEASE,
    EXPERIMENT,
    KILL_SWITCH,
    PERMANENT;

    public static @Nullable Lifecycle parse(String raw) {
      return switch (raw) {
        case "RELEASE" -> RELEASE;
        case "EXPERIMENT" -> EXPERIMENT;
        case "KILL_SWITCH" -> KILL_SWITCH;
        case "PERMANENT" -> PERMANENT;
        default -> null;
      };
    }
  }

  /** Who may mutate client overrides on a flag. */
  public enum Governance {
    OPERATORS_ONLY,
    CLIENT_MANAGED;

    public static @Nullable Governance parse(String raw) {
      return switch (raw) {
        case "OPERATORS_ONLY" -> OPERATORS_ONLY;
        case "CLIENT_MANAGED" -> CLIENT_MANAGED;
        default -> null;
      };
    }
  }

  /** Validates every static invariant on construction. */
  public FlagDefinition {
    allowedValues = List.copyOf(allowedValues);
    if (!isValidKey(key)) {
      throw new IllegalArgumentException("flags: key '" + key + "' must match ^[a-z][a-z0-9._-]{0,99}$");
    }
    if (description.length() > MAX_DESCRIPTION_LENGTH) {
      throw new IllegalArgumentException("flags: '" + key + "' description exceeds " + MAX_DESCRIPTION_LENGTH + " characters");
    }
    if (reviewAfter != null && !reviewAfter.isEmpty()) {
      try {
        LocalDate.parse(reviewAfter);
      } catch (DateTimeParseException e) {
        throw new IllegalArgumentException("flags: '" + key + "' reviewAfter '" + reviewAfter + "' must be YYYY-MM-DD", e);
      }
    } else {
      reviewAfter = null;
    }
    switch (valueType) {
      case BOOL -> {
        if (!allowedValues.isEmpty()) {
          throw new IllegalArgumentException("flags: bool flag '" + key + "' must not declare allowedValues");
        }
      }
      case ENUM -> {
        if (allowedValues.isEmpty()) {
          throw new IllegalArgumentException("flags: enum flag '" + key + "' must declare at least one allowed value");
        }
        Set<String> seen = new HashSet<>();
        for (String v : allowedValues) {
          if (!isValidEnumValue(v)) {
            throw new IllegalArgumentException("flags: enum flag '" + key + "' has invalid allowed value '" + v + "'");
          }
          if (!seen.add(v)) {
            throw new IllegalArgumentException("flags: enum flag '" + key + "' duplicates allowed value '" + v + "'");
          }
        }
        if (!seen.contains(defaultEnum)) {
          throw new IllegalArgumentException("flags: enum flag '" + key + "' default '" + defaultEnum + "' is not in allowedValues");
        }
      }
    }
  }

  /** Reports whether key satisfies the flag key grammar. */
  public static boolean isValidKey(String key) {
    return KEY_PATTERN.matcher(key).matches();
  }

  /** Reports whether value satisfies the enum variant grammar. */
  public static boolean isValidEnumValue(String value) {
    return ENUM_VALUE_PATTERN.matcher(value).matches();
  }

  /** Returns the code-declared default as a Boolean or String. */
  public Object defaultAny() {
    return switch (valueType) {
      case BOOL -> defaultBool;
      case ENUM -> defaultEnum;
    };
  }

  /** Returns the value emitted when the master kill switch is active. */
  public Object offValueAny() {
    return switch (valueType) {
      case BOOL -> Boolean.FALSE;
      case ENUM -> defaultEnum;
    };
  }

  /** Reports whether raw is a valid value for this definition. */
  public boolean validateValue(@Nullable Object raw) {
    return switch (valueType) {
      case BOOL -> raw instanceof Boolean;
      case ENUM -> raw instanceof String s && allowedValues.contains(s);
    };
  }
}
