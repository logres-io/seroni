package io.logres.seroni.flags;

import io.logres.seroni.flags.FlagModel.Clause;
import io.logres.seroni.flags.FlagModel.ClientOverride;
import io.logres.seroni.flags.FlagModel.FlagSnapshot;
import io.logres.seroni.flags.FlagModel.FlagState;
import io.logres.seroni.flags.FlagModel.Op;
import io.logres.seroni.flags.FlagModel.Rollout;
import io.logres.seroni.flags.FlagModel.Rule;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/**
 * Pure, deterministic 4-step feature flag evaluator matching {@code docs/contracts/flags.md}
 * section 4 and {@code conformance/flags/evaluation.json}.
 */
public final class FlagEvaluator {

  private FlagEvaluator() {}

  record IndexedFlag(FlagState state, Map<String, ClientOverride> clients) {}

  record IndexedSnapshot(String revision, Map<String, IndexedFlag> byKey) {
    static final IndexedSnapshot EMPTY = new IndexedSnapshot("", Map.of());
  }

  static IndexedSnapshot index(FlagSnapshot snapshot) {
    Map<String, IndexedFlag> byKey = new HashMap<>(snapshot.flags().size() * 2);
    for (FlagState st : snapshot.flags()) {
      Map<String, ClientOverride> cm = new HashMap<>(st.clientOverrides().size() * 4);
      for (Map.Entry<String, ClientOverride> e : st.clientOverrides().entrySet()) {
        String cid = e.getKey();
        ClientOverride ov = e.getValue();
        cm.put(cid, ov);
        if (ov.clientIdentifier() != null && !ov.clientIdentifier().isEmpty() && !ov.clientIdentifier().equals(cid)) {
          cm.putIfAbsent(ov.clientIdentifier(), ov);
        }
      }
      byKey.put(st.key(), new IndexedFlag(st, Map.copyOf(cm)));
    }
    return new IndexedSnapshot(snapshot.revision(), Map.copyOf(byKey));
  }

  /** Evaluates a single flag against an unindexed FlagState (may be null). */
  public static EvalResult<Object> evaluate(
      FlagDefinition def, @Nullable FlagState state, EvalContext evalCtx) {
    if (state == null) {
      return new EvalResult<>(def.defaultAny(), EvalReason.CODE_DEFAULT, "");
    }
    Map<String, ClientOverride> cm = new HashMap<>(state.clientOverrides().size() * 4);
    for (Map.Entry<String, ClientOverride> e : state.clientOverrides().entrySet()) {
      cm.put(e.getKey(), e.getValue());
      String alias = e.getValue().clientIdentifier();
      if (alias != null && !alias.isEmpty() && !alias.equals(e.getKey())) {
        cm.putIfAbsent(alias, e.getValue());
      }
    }
    return evalIndexed(def, new IndexedFlag(state, cm), evalCtx);
  }

  static EvalResult<Object> evalIndexed(
      FlagDefinition def, @Nullable IndexedFlag indexed, EvalContext evalCtx) {
    if (indexed == null) {
      return new EvalResult<>(def.defaultAny(), EvalReason.CODE_DEFAULT, "");
    }
    FlagState st = indexed.state();

    // Step 2: Master kill switch always wins.
    if (st.killed()) {
      return new EvalResult<>(def.offValueAny(), EvalReason.KILLED, "");
    }

    // Step 3: Per-client override (matched by canonical clientId or clientIdentifier alias).
    if (!evalCtx.client().isEmpty() && !indexed.clients().isEmpty()) {
      ClientOverride ov = indexed.clients().get(evalCtx.client());
      if (ov != null) {
        for (Rule r : ov.subRules()) {
          if (matchRule(r, st.salt(), def.key(), evalCtx)) {
            return checked(def, r.value(), EvalReason.CLIENT_RULE, r.id());
          }
        }
        if (ov.value() != null) {
          return checked(def, ov.value(), EvalReason.CLIENT_OVERRIDE, "");
        }
      }
    }

    // Step 4: Global targeting rules (ordered, first match wins).
    for (Rule r : st.rules()) {
      if (matchRule(r, st.salt(), def.key(), evalCtx)) {
        return checked(def, r.value(), EvalReason.GLOBAL_RULE, r.id());
      }
    }

    // Step 5: Stored global default, else code default.
    if (st.defaultValue() != null) {
      return checked(def, st.defaultValue(), EvalReason.GLOBAL_DEFAULT, "");
    }
    return new EvalResult<>(def.defaultAny(), EvalReason.CODE_DEFAULT, "");
  }

  private static EvalResult<Object> checked(
      FlagDefinition def, @Nullable Object raw, EvalReason reason, String ruleId) {
    if (!def.validateValue(raw) || raw == null) {
      return new EvalResult<>(def.defaultAny(), EvalReason.FALLBACK_ERROR, "");
    }
    return new EvalResult<>(raw, reason, ruleId);
  }

  private static boolean matchRule(Rule rule, String salt, String flagKey, EvalContext evalCtx) {
    for (Clause c : rule.clauses()) {
      if (!matchClause(c, evalCtx)) {
        return false;
      }
    }
    if (rule.rollout() != null) {
      return matchRollout(rule.rollout(), salt, flagKey, evalCtx);
    }
    return true;
  }

  private static boolean matchClause(Clause c, EvalContext evalCtx) {
    if (c.values().isEmpty()) {
      return false;
    }
    if (c.attribute().equals("role")) {
      return matchRoleClause(c.op(), c.values(), evalCtx.roles());
    }
    String val = lookupSingleAttr(c.attribute(), evalCtx);
    if (val == null || val.isEmpty()) {
      return false;
    }
    return switch (c.op()) {
      case EQ, IN -> c.values().contains(val);
      case NEQ, NOT_IN -> !c.values().contains(val);
      case PREFIX -> {
        for (String p : c.values()) {
          if (!p.isEmpty() && val.startsWith(p)) {
            yield true;
          }
        }
        yield false;
      }
      case SEMVER_GTE -> {
        Semver a = parseSemver(val);
        Semver b = parseSemver(c.values().getFirst());
        yield a != null && b != null && compareSemver(a, b) >= 0;
      }
      case SEMVER_LT -> {
        Semver a = parseSemver(val);
        Semver b = parseSemver(c.values().getFirst());
        yield a != null && b != null && compareSemver(a, b) < 0;
      }
    };
  }

  private static boolean matchRoleClause(Op op, List<String> values, List<String> roles) {
    if (roles.isEmpty()) {
      return false;
    }
    return switch (op) {
      case EQ, IN -> {
        for (String r : roles) {
          if (values.contains(r)) {
            yield true;
          }
        }
        yield false;
      }
      case NEQ, NOT_IN -> {
        for (String r : roles) {
          if (values.contains(r)) {
            yield false;
          }
        }
        yield true;
      }
      case PREFIX -> {
        for (String r : roles) {
          for (String p : values) {
            if (!p.isEmpty() && r.startsWith(p)) {
              yield true;
            }
          }
        }
        yield false;
      }
      case SEMVER_GTE, SEMVER_LT -> false;
    };
  }

  private static @Nullable String lookupSingleAttr(String attr, EvalContext evalCtx) {
    return switch (attr) {
      case "client" -> evalCtx.client();
      case "principal" -> evalCtx.principal();
      case "principalKind" -> evalCtx.principalKind();
      case "tier" -> evalCtx.tier();
      default -> {
        if (attr.startsWith("attr.")) {
          yield evalCtx.attrs().get(attr.substring("attr.".length()));
        }
        yield null;
      }
    };
  }

  /** Deterministic SHA-256 big-endian uint64 % 100 bucket matching Go and platform appupdate. */
  public static int rolloutBucket(String salt, String flagKey, String bucketVal) {
    try {
      MessageDigest md = MessageDigest.getInstance("SHA-256");
      byte[] sum = md.digest((salt + ":" + flagKey + ":" + bucketVal).getBytes(StandardCharsets.UTF_8));
      long u = ByteBuffer.wrap(sum, 0, 8).getLong();
      return (int) Long.remainderUnsigned(u, 100L);
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 unavailable", e);
    }
  }

  private static boolean matchRollout(Rollout r, String salt, String flagKey, EvalContext evalCtx) {
    if (r.percent() <= 0) {
      return false;
    }
    if (r.percent() >= 100) {
      return true;
    }
    String by = (r.bucketBy() == null || r.bucketBy().isEmpty()) ? "client" : r.bucketBy();
    String bucketVal =
        switch (by) {
          case "client" -> evalCtx.client();
          case "principal" -> evalCtx.principal();
          default -> by.startsWith("attr.") ? evalCtx.attrs().get(by.substring("attr.".length())) : null;
        };
    if (bucketVal == null || bucketVal.isEmpty()) {
      return false;
    }
    return rolloutBucket(salt, flagKey, bucketVal) < r.percent();
  }

  static boolean isValidSemver(String raw) {
    return parseSemver(raw) != null;
  }

  private record Semver(long major, long minor, long patch, List<String> pre) {}

  private static @Nullable Semver parseSemver(String raw) {
    String s = raw.startsWith("v") ? raw.substring(1) : raw;
    int plus = s.indexOf('+');
    if (plus >= 0) {
      s = s.substring(0, plus);
    }
    List<String> pre = List.of();
    int dash = s.indexOf('-');
    if (dash >= 0) {
      String prePart = s.substring(dash + 1);
      if (prePart.isEmpty()) {
        return null;
      }
      String[] ids = prePart.split("\\.", -1);
      for (String id : ids) {
        if (id.isEmpty()) {
          return null;
        }
      }
      pre = List.of(ids);
      s = s.substring(0, dash);
    }
    String[] parts = s.split("\\.", -1);
    if (parts.length != 3) {
      return null;
    }
    Long maj = parseSemverNum(parts[0]);
    Long min = parseSemverNum(parts[1]);
    Long pat = parseSemverNum(parts[2]);
    if (maj == null || min == null || pat == null) {
      return null;
    }
    return new Semver(maj, min, pat, pre);
  }

  private static @Nullable Long parseSemverNum(String s) {
    if (s.isEmpty() || (s.length() > 1 && s.charAt(0) == '0')) {
      return null;
    }
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c < '0' || c > '9') {
        return null;
      }
    }
    try {
      return Long.parseUnsignedLong(s);
    } catch (NumberFormatException e) {
      return null;
    }
  }

  private static int compareSemver(Semver a, Semver b) {
    int cmp = Long.compareUnsigned(a.major(), b.major());
    if (cmp != 0) {
      return cmp;
    }
    cmp = Long.compareUnsigned(a.minor(), b.minor());
    if (cmp != 0) {
      return cmp;
    }
    cmp = Long.compareUnsigned(a.patch(), b.patch());
    if (cmp != 0) {
      return cmp;
    }
    if (a.pre().isEmpty() && b.pre().isEmpty()) {
      return 0;
    }
    if (a.pre().isEmpty()) {
      return 1;
    }
    if (b.pre().isEmpty()) {
      return -1;
    }
    int n = Math.min(a.pre().size(), b.pre().size());
    for (int i = 0; i < n; i++) {
      String ai = a.pre().get(i);
      String bi = b.pre().get(i);
      if (ai.equals(bi)) {
        continue;
      }
      Long an = parseSemverNum(ai);
      Long bn = parseSemverNum(bi);
      if (an != null && bn != null) {
        return Long.compareUnsigned(an, bn);
      }
      if (an != null) {
        return -1;
      }
      if (bn != null) {
        return 1;
      }
      return ai.compareTo(bi);
    }
    return Integer.compare(a.pre().size(), b.pre().size());
  }
}
