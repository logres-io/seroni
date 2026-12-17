package io.logres.seroni.flags;

import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagDefinition.Lifecycle;
import io.logres.seroni.flags.FlagDefinition.ValueType;
import java.util.List;
import org.jspecify.annotations.Nullable;

/** Code-declared boolean feature flag. */
public final class BoolFlag {

  private final FlagDefinition def;

  private BoolFlag(FlagDefinition def) {
    this.def = def;
  }

  /** Declares a boolean flag with key and safe default. */
  public static BoolFlag of(String key, boolean defaultValue) {
    return new BoolFlag(
        new FlagDefinition(
            key,
            ValueType.BOOL,
            List.of(),
            defaultValue,
            "",
            "",
            Lifecycle.RELEASE,
            Governance.OPERATORS_ONLY,
            false,
            null));
  }

  public String key() {
    return def.key();
  }

  public boolean defaultValue() {
    return def.defaultBool();
  }

  public FlagDefinition definition() {
    return def;
  }

  public BoolFlag description(String text) {
    return with(text.trim(), def.lifecycle(), def.governance(), def.exposeToClient(), def.reviewAfter());
  }

  public BoolFlag lifecycle(Lifecycle lifecycle) {
    return with(def.description(), lifecycle, def.governance(), def.exposeToClient(), def.reviewAfter());
  }

  public BoolFlag governance(Governance governance) {
    return with(def.description(), def.lifecycle(), governance, def.exposeToClient(), def.reviewAfter());
  }

  public BoolFlag exposeToClient() {
    return with(def.description(), def.lifecycle(), def.governance(), true, def.reviewAfter());
  }

  public BoolFlag reviewAfter(@Nullable String isoDate) {
    return with(def.description(), def.lifecycle(), def.governance(), def.exposeToClient(), isoDate);
  }

  private BoolFlag with(
      String description,
      Lifecycle lifecycle,
      Governance governance,
      boolean exposeToClient,
      @Nullable String reviewAfter) {
    return new BoolFlag(
        new FlagDefinition(
            def.key(),
            ValueType.BOOL,
            List.of(),
            def.defaultBool(),
            "",
            description,
            lifecycle,
            governance,
            exposeToClient,
            reviewAfter));
  }
}
