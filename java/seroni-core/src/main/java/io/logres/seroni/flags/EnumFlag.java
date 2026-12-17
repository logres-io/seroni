package io.logres.seroni.flags;

import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagDefinition.Lifecycle;
import io.logres.seroni.flags.FlagDefinition.ValueType;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * Code-declared closed-enum feature flag mapping a finite wire string set to Java type {@code T}
 * (a Java {@code enum} or {@code String}).
 *
 * @param <T> the variant type
 */
public final class EnumFlag<T> {

  private final FlagDefinition def;
  private final T defaultValue;
  private final Map<String, T> byWire;

  private EnumFlag(FlagDefinition def, T defaultValue, Map<String, T> byWire) {
    this.def = def;
    this.defaultValue = defaultValue;
    this.byWire = Map.copyOf(byWire);
  }

  /** Declares a string-backed closed-enum flag. */
  public static EnumFlag<String> ofStrings(String key, String defaultValue, List<String> allowed) {
    Map<String, String> map = new LinkedHashMap<>();
    for (String s : allowed) {
      map.put(s, s);
    }
    FlagDefinition d =
        new FlagDefinition(
            key,
            ValueType.ENUM,
            allowed,
            false,
            defaultValue,
            "",
            Lifecycle.RELEASE,
            Governance.OPERATORS_ONLY,
            false,
            null);
    return new EnumFlag<>(d, defaultValue, map);
  }

  /** Declares a Java {@code enum}-backed closed-enum flag using {@code wireName} per constant. */
  public static <E extends Enum<E>> EnumFlag<E> ofEnum(
      String key, Class<E> enumType, E defaultValue, Function<E, String> wireName) {
    E[] constants = enumType.getEnumConstants();
    List<String> allowed = new ArrayList<>(constants.length);
    Map<String, E> map = new LinkedHashMap<>();
    for (E c : constants) {
      String wire = wireName.apply(c);
      allowed.add(wire);
      map.put(wire, c);
    }
    String defWire = wireName.apply(defaultValue);
    FlagDefinition d =
        new FlagDefinition(
            key,
            ValueType.ENUM,
            allowed,
            false,
            defWire,
            "",
            Lifecycle.RELEASE,
            Governance.OPERATORS_ONLY,
            false,
            null);
    return new EnumFlag<>(d, defaultValue, map);
  }

  public String key() {
    return def.key();
  }

  public T defaultValue() {
    return defaultValue;
  }

  public FlagDefinition definition() {
    return def;
  }

  @Nullable T fromWire(String wire) {
    return byWire.get(wire);
  }

  public EnumFlag<T> description(String text) {
    return with(text.trim(), def.lifecycle(), def.governance(), def.exposeToClient(), def.reviewAfter());
  }

  public EnumFlag<T> lifecycle(Lifecycle lifecycle) {
    return with(def.description(), lifecycle, def.governance(), def.exposeToClient(), def.reviewAfter());
  }

  public EnumFlag<T> governance(Governance governance) {
    return with(def.description(), def.lifecycle(), governance, def.exposeToClient(), def.reviewAfter());
  }

  public EnumFlag<T> exposeToClient() {
    return with(def.description(), def.lifecycle(), def.governance(), true, def.reviewAfter());
  }

  public EnumFlag<T> reviewAfter(@Nullable String isoDate) {
    return with(def.description(), def.lifecycle(), def.governance(), def.exposeToClient(), isoDate);
  }

  private EnumFlag<T> with(
      String description,
      Lifecycle lifecycle,
      Governance governance,
      boolean exposeToClient,
      @Nullable String reviewAfter) {
    return new EnumFlag<>(
        new FlagDefinition(
            def.key(),
            ValueType.ENUM,
            def.allowedValues(),
            false,
            def.defaultEnum(),
            description,
            lifecycle,
            governance,
            exposeToClient,
            reviewAfter),
        defaultValue,
        byWire);
  }
}
