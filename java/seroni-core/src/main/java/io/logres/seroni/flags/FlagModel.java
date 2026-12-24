package io.logres.seroni.flags;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Immutable data records for rulesets, snapshots, and admin mutations (flags contract sections 4
 * and 5).
 */
public final class FlagModel {

  private FlagModel() {}

  /** The fixed set of 7 targeting operators. */
  public enum Op {
    EQ("eq"),
    NEQ("neq"),
    IN("in"),
    NOT_IN("not_in"),
    PREFIX("prefix"),
    SEMVER_GTE("semver_gte"),
    SEMVER_LT("semver_lt");

    private final String wire;

    Op(String wire) {
      this.wire = wire;
    }

    public String wire() {
      return wire;
    }

    public static @Nullable Op parse(String raw) {
      return switch (raw) {
        case "eq" -> EQ;
        case "neq" -> NEQ;
        case "in" -> IN;
        case "not_in" -> NOT_IN;
        case "prefix" -> PREFIX;
        case "semver_gte" -> SEMVER_GTE;
        case "semver_lt" -> SEMVER_LT;
        default -> null;
      };
    }
  }

  /** One targeting clause matched against an {@link EvalContext}. */
  public record Clause(String attribute, Op op, List<String> values) {
    public Clause {
      values = List.copyOf(values);
    }

    public void validate() {
      if (!isValidAttribute(attribute)) {
        throw FlagException.validation("invalid clause attribute '" + attribute + "'");
      }
      if (values.isEmpty()) {
        throw FlagException.validation("clause on '" + attribute + "' requires at least one value");
      }
      if ((op == Op.SEMVER_GTE || op == Op.SEMVER_LT) && !FlagEvaluator.isValidSemver(values.getFirst())) {
        throw FlagException.validation("clause on '" + attribute + "' has invalid semver '" + values.getFirst() + "'");
      }
    }

    private static boolean isValidAttribute(String attr) {
      if (attr.equals("client")
          || attr.equals("principal")
          || attr.equals("principalKind")
          || attr.equals("tier")
          || attr.equals("role")) {
        return true;
      }
      if (attr.startsWith("attr.")) {
        int len = attr.length() - "attr.".length();
        return len > 0 && len <= 64;
      }
      return false;
    }
  }

  /** Deterministic percentage rollout configuration. */
  public record Rollout(int percent, @Nullable String bucketBy) {
    public void validate() {
      if (percent < 0 || percent > 100) {
        throw FlagException.validation("rollout percent " + percent + " must be 0..100");
      }
      if (bucketBy == null || bucketBy.isEmpty() || bucketBy.equals("client") || bucketBy.equals("principal")) {
        return;
      }
      if (bucketBy.startsWith("attr.")) {
        int len = bucketBy.length() - "attr.".length();
        if (len > 0 && len <= 64) {
          return;
        }
      }
      throw FlagException.validation("invalid rollout bucketBy '" + bucketBy + "'");
    }
  }

  /** One ordered targeting rule (clauses are ANDed; optional rollout). */
  public record Rule(String id, List<Clause> clauses, @Nullable Rollout rollout, Object value) {
    public Rule {
      clauses = List.copyOf(clauses);
    }

    public void validate(FlagDefinition def) {
      if (id.isBlank()) {
        throw FlagException.validation("rule id is required");
      }
      for (Clause c : clauses) {
        c.validate();
      }
      if (rollout != null) {
        rollout.validate();
      }
      if (!def.validateValue(value)) {
        throw FlagException.validation("rule '" + id + "': value '" + value + "' is invalid for flag '" + def.key() + "'");
      }
    }
  }

  /** Per-client override with optional sub-rules and operator lock. */
  public record ClientOverride(
      @Nullable String clientIdentifier,
      boolean locked,
      @Nullable Object value,
      List<Rule> subRules) {
    public ClientOverride {
      subRules = List.copyOf(subRules);
    }
  }

  /** Runtime ruleset for one flag inside a {@link FlagSnapshot}. */
  public record FlagState(
      String key,
      FlagDefinition.ValueType valueType,
      boolean killed,
      @Nullable Object defaultValue,
      String salt,
      List<Rule> rules,
      Map<String, ClientOverride> clientOverrides) {
    public FlagState {
      rules = List.copyOf(rules);
      clientOverrides = Map.copyOf(clientOverrides);
    }
  }

  /** Immutable, revisioned snapshot of all flags for an application. */
  public record FlagSnapshot(@Nullable String application, String revision, List<FlagState> flags) {
    public FlagSnapshot {
      flags = List.copyOf(flags);
    }
  }

  /** Full managed view of one flag returned by {@link FlagManager}. */
  public record ManagedFlag(
      FlagDefinition definition,
      boolean inCode,
      FlagState state,
      long version,
      Instant updatedAt) {}

  /** Operator-level update request. */
  public record UpdateFlagInput(
      @Nullable Boolean killed,
      @Nullable Object defaultValue,
      boolean setDefault,
      boolean clearDefault,
      List<Rule> rules,
      boolean setRules) {
    public UpdateFlagInput {
      rules = List.copyOf(rules);
    }
  }

  /**
   * Per-client override update request.
   *
   * @param asClient makes the change as an administrator of the client and not as an operator: the
   *     store refuses it unless the flag is {@code CLIENT_MANAGED}, and while an operator has locked
   *     the override. It checks both where it writes, so that a lock set at the same moment is never
   *     passed
   */
  public record ClientOverrideInput(
      @Nullable String clientIdentifier,
      @Nullable Object value,
      boolean setValue,
      boolean clearValue,
      List<Rule> subRules,
      boolean setSubRules,
      @Nullable Boolean locked,
      boolean asClient) {
    public ClientOverrideInput {
      subRules = List.copyOf(subRules);
    }

    /** An operator's change. */
    public ClientOverrideInput(
        @Nullable String clientIdentifier,
        @Nullable Object value,
        boolean setValue,
        boolean clearValue,
        List<Rule> subRules,
        boolean setSubRules,
        @Nullable Boolean locked) {
      this(clientIdentifier, value, setValue, clearValue, subRules, setSubRules, locked, false);
    }
  }

  /** Server-evaluated flat flag map safe to send to browsers and mobile devices. */
  public record ClientExposedSnapshot(String revision, Map<String, Object> flags) {
    public ClientExposedSnapshot {
      flags = Map.copyOf(flags);
    }
  }
}
