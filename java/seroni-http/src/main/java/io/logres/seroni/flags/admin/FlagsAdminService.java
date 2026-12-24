package io.logres.seroni.flags.admin;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.flags.EvalContext;
import io.logres.seroni.flags.EvalResult;
import io.logres.seroni.flags.FlagDefinition;
import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagException;
import io.logres.seroni.flags.FlagManager;
import io.logres.seroni.flags.FlagModel.Clause;
import io.logres.seroni.flags.FlagModel.ClientOverride;
import io.logres.seroni.flags.FlagModel.ClientOverrideInput;
import io.logres.seroni.flags.FlagModel.FlagState;
import io.logres.seroni.flags.FlagModel.ManagedFlag;
import io.logres.seroni.flags.FlagModel.Op;
import io.logres.seroni.flags.FlagModel.Rollout;
import io.logres.seroni.flags.FlagModel.Rule;
import io.logres.seroni.flags.FlagModel.UpdateFlagInput;
import io.logres.seroni.flags.Flags;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlag;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagClause;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagClientOverride;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagClientOverrideBody;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagRollout;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagRule;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagSimulateBody;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagSimulateResult;
import io.logres.seroni.flags.admin.FlagsAdminApi.AdminFlagUpdateBody;
import io.logres.seroni.flags.admin.FlagsAdminApi.FlagValue;
import io.logres.seroni.http.HttpException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/** Direct in-process service for server-rendered admin pages and HTTP handlers. */
public final class FlagsAdminService {

  private static final Logger LOG = LoggerFactory.getLogger(FlagsAdminService.class);

  private final Flags flags;
  private final String managePermission;

  public FlagsAdminService(Flags flags, String managePermission) {
    this.flags = flags;
    this.managePermission = managePermission;
  }

  public List<AdminFlag> list(Context cx) {
    boolean isOp = cx.isPlatformOperator();
    Optional<FlagManager> manager = flags.manager();
    if (manager.isEmpty()) {
      List<AdminFlag> out = new ArrayList<>();
      for (FlagDefinition d : flags.definitions()) {
        if (!isOp && d.governance() != Governance.CLIENT_MANAGED) {
          continue;
        }
        FlagState st = new FlagState(d.key(), d.valueType(), false, null, d.key(), List.of(), Map.of());
        out.add(project(new ManagedFlag(d, true, st, 1, Instant.EPOCH), cx, isOp));
      }
      return List.copyOf(out);
    }
    try {
      List<AdminFlag> out = new ArrayList<>();
      for (ManagedFlag mf : manager.get().listFlags()) {
        if (!isOp && mf.definition().governance() != Governance.CLIENT_MANAGED) {
          continue;
        }
        out.add(project(mf, cx, isOp));
      }
      return List.copyOf(out);
    } catch (FlagException e) {
      throw mapException(e);
    }
  }

  public AdminFlag get(Context cx, String key) {
    FlagManager m = requireManager();
    try {
      ManagedFlag mf = m.getFlag(key);
      boolean isOp = cx.isPlatformOperator();
      if (!isOp && mf.definition().governance() != Governance.CLIENT_MANAGED) {
        throw new HttpException(404, "FLAG_NOT_FOUND", "no feature flag is named '" + key + "'");
      }
      return project(mf, cx, isOp);
    } catch (FlagException e) {
      throw mapException(e);
    }
  }

  public AdminFlag update(Context cx, String key, AdminFlagUpdateBody body) {
    if (!isOperatorManager(cx)) {
      throw new HttpException(403, "FLAG_OPERATORS_ONLY", "only platform operators may modify global flag settings");
    }
    FlagManager m = requireManager();
    try {
      List<Rule> rules = rulesFromWire(body.rules());
      ManagedFlag updated =
          m.updateFlag(
              cx,
              key,
              new UpdateFlagInput(
                  body.killed(),
                  body.defaultOverride() == null ? null : body.defaultOverride().raw(),
                  Boolean.TRUE.equals(body.setDefault()),
                  Boolean.TRUE.equals(body.clearDefault()),
                  rules,
                  Boolean.TRUE.equals(body.setRules())));
      logChange(cx, "UpdateFeatureFlag", key, null);
      safeRefresh();
      return project(updated, cx, true);
    } catch (FlagException e) {
      throw mapException(e);
    }
  }

  public AdminFlag setClientOverride(Context cx, String key, String clientId, AdminFlagClientOverrideBody body) {
    FlagManager m = requireManager();
    try {
      ManagedFlag mf = m.getFlag(key);
      boolean isOp = isOperatorManager(cx);
      if (!isOp) {
        if (mf.definition().governance() != Governance.CLIENT_MANAGED) {
          throw new HttpException(403, "FLAG_OPERATORS_ONLY", "flag '" + key + "' is operators-only");
        }
        if (body.locked() != null) {
          throw new HttpException(403, "FLAG_OPERATORS_ONLY", "only platform operators may lock or unlock a client override");
        }
        checkClientConfinement(cx, clientId);
        ClientOverride existing = findOverride(mf.state().clientOverrides(), clientId);
        if (existing != null && existing.locked()) {
          throw new HttpException(403, "FLAG_LOCKED", "client override for '" + key + "' is locked by an operator");
        }
      }
      List<Rule> subRules = rulesFromWire(body.subRules());
      ManagedFlag updated =
          m.setClientOverride(
              cx,
              key,
              clientId,
              new ClientOverrideInput(
                  null,
                  body.value() == null ? null : body.value().raw(),
                  Boolean.TRUE.equals(body.setValue()),
                  Boolean.TRUE.equals(body.clearValue()),
                  subRules,
                  Boolean.TRUE.equals(body.setSubRules()),
                  body.locked(),
                  !isOp));
      logChange(cx, "SetFeatureFlagClientOverride", key, clientId);
      safeRefresh();
      return project(updated, cx, isOp);
    } catch (FlagException e) {
      throw mapException(e);
    }
  }

  public AdminFlag deleteClientOverride(Context cx, String key, String clientId) {
    FlagManager m = requireManager();
    try {
      ManagedFlag mf = m.getFlag(key);
      boolean isOp = isOperatorManager(cx);
      if (!isOp) {
        if (mf.definition().governance() != Governance.CLIENT_MANAGED) {
          throw new HttpException(403, "FLAG_OPERATORS_ONLY", "flag '" + key + "' is operators-only");
        }
        checkClientConfinement(cx, clientId);
        ClientOverride existing = findOverride(mf.state().clientOverrides(), clientId);
        if (existing != null && existing.locked()) {
          throw new HttpException(403, "FLAG_LOCKED", "client override for '" + key + "' is locked by an operator");
        }
      }
      ManagedFlag updated = m.deleteClientOverride(cx, key, clientId, !isOp);
      logChange(cx, "DeleteFeatureFlagClientOverride", key, clientId);
      safeRefresh();
      return project(updated, cx, isOp);
    } catch (FlagException e) {
      throw mapException(e);
    }
  }

  public AdminFlagSimulateResult simulate(Context cx, String key, AdminFlagSimulateBody body) {
    if (!isOperatorManager(cx)) {
      throw new HttpException(403, "FLAG_OPERATORS_ONLY", "only platform operators may simulate evaluations");
    }
    String client = body.client() == null ? "" : body.client();
    EvalContext ec =
        new EvalContext(
            client,
            body.principal(),
            body.principalKind(),
            body.tier(),
            body.roles() == null ? List.of() : body.roles(),
            body.attrs() == null ? Map.of() : body.attrs());
    EvalResult<Object> res =
        flags
            .simulate(key, ec)
            .orElseThrow(() -> new HttpException(404, "FLAG_NOT_FOUND", "no declared feature flag is named '" + key + "'"));
    return new AdminFlagSimulateResult(
        key,
        new FlagValue(res.value()),
        res.reason().name(),
        res.ruleId().isEmpty() ? null : res.ruleId());
  }

  public void deleteOrphan(Context cx, String key) {
    if (!isOperatorManager(cx)) {
      throw new HttpException(403, "FLAG_OPERATORS_ONLY", "only platform operators may delete orphaned flags");
    }
    FlagManager m = requireManager();
    try {
      m.deleteOrphan(cx, key);
      logChange(cx, "DeleteFeatureFlag", key, null);
      safeRefresh();
    } catch (FlagException e) {
      throw mapException(e);
    }
  }

  /** The one log line of a change: which flag, by whom, and for which client; never the value. */
  private static void logChange(Context cx, String operation, String key, @Nullable String clientId) {
    var line = LOG.atInfo().addKeyValue("operation", operation).addKeyValue("flag", key);
    line = line.addKeyValue("correlation_id", cx.correlationId().value());
    if (clientId != null) {
      line = line.addKeyValue("for_client", clientId);
    }
    if (cx.findPrincipal().isPresent()) {
      line = line.addKeyValue("principal", cx.findPrincipal().get().value());
    }
    if (cx.findActor().isPresent()) {
      line = line.addKeyValue("operator", cx.findActor().get().id());
    }
    line.log("feature flag changed");
  }

  private boolean isOperatorManager(Context cx) {
    return cx.isPlatformOperator() && cx.hasPermission(managePermission);
  }

  private FlagManager requireManager() {
    return flags
        .manager()
        .orElseThrow(() -> new HttpException(501, "FLAGS_READ_ONLY", "configured flags driver does not support writes"));
  }

  private void safeRefresh() {
    try {
      flags.refresh();
    } catch (RuntimeException ignored) {
      // Refresh failure already logged; write succeeded.
    }
  }

  private static void checkClientConfinement(Context cx, String targetClient) {
    if (cx.client().equals(ClientId.PLATFORM) || !cx.client().value().equals(targetClient)) {
      throw new HttpException(403, "CLIENT_FORBIDDEN", "caller may only manage overrides for their own client");
    }
  }

  private static @Nullable ClientOverride findOverride(Map<String, ClientOverride> overrides, String target) {
    ClientOverride direct = overrides.get(target);
    if (direct != null) {
      return direct;
    }
    for (ClientOverride ov : overrides.values()) {
      if (target.equals(ov.clientIdentifier())) {
        return ov;
      }
    }
    return null;
  }

  private static AdminFlag project(ManagedFlag mf, Context cx, boolean isOp) {
    FlagDefinition d = mf.definition();
    FlagState st = mf.state();
    List<AdminFlagClientOverride> ovs = new ArrayList<>();
    String callerClient = cx.client().value();
    st.clientOverrides().entrySet().stream()
        .sorted(Comparator.comparing(Map.Entry::getKey))
        .forEach(
            e -> {
              ClientOverride ov = e.getValue();
              if (!isOp && !e.getKey().equals(callerClient) && !callerClient.equals(ov.clientIdentifier())) {
                return;
              }
              ovs.add(
                  new AdminFlagClientOverride(
                      e.getKey(),
                      ov.clientIdentifier(),
                      ov.locked(),
                      ov.value() == null ? null : new FlagValue(ov.value()),
                      rulesToWire(ov.subRules())));
            });
    return new AdminFlag(
        d.key(),
        d.valueType().name(),
        d.allowedValues(),
        new FlagValue(d.defaultAny()),
        d.description().isEmpty() ? null : d.description(),
        d.lifecycle().name(),
        d.governance().name(),
        d.exposeToClient(),
        d.reviewAfter(),
        mf.inCode(),
        st.killed(),
        st.defaultValue() == null ? null : new FlagValue(st.defaultValue()),
        isOp ? rulesToWire(st.rules()) : List.of(),
        List.copyOf(ovs),
        mf.version(),
        mf.updatedAt());
  }

  private static List<AdminFlagRule> rulesToWire(List<Rule> rules) {
    if (rules.isEmpty()) {
      return List.of();
    }
    List<AdminFlagRule> out = new ArrayList<>(rules.size());
    for (Rule r : rules) {
      List<AdminFlagClause> cs = new ArrayList<>(r.clauses().size());
      for (Clause c : r.clauses()) {
        cs.add(new AdminFlagClause(c.attribute(), c.op().wire(), c.values()));
      }
      @Nullable AdminFlagRollout ro =
          r.rollout() == null ? null : new AdminFlagRollout(r.rollout().percent(), r.rollout().bucketBy());
      out.add(new AdminFlagRule(r.id(), List.copyOf(cs), ro, new FlagValue(r.value())));
    }
    return List.copyOf(out);
  }

  private static List<Rule> rulesFromWire(@Nullable List<AdminFlagRule> rules) {
    if (rules == null || rules.isEmpty()) {
      return List.of();
    }
    List<Rule> out = new ArrayList<>(rules.size());
    for (AdminFlagRule r : rules) {
      List<Clause> cs = new ArrayList<>();
      for (AdminFlagClause c : r.clauses()) {
        Op op = Op.parse(c.op());
        if (op == null) {
          throw new HttpException(400, "VALIDATION", "unknown clause operator: " + c.op());
        }
        cs.add(new Clause(c.attribute(), op, c.values()));
      }
      @Nullable Rollout ro = r.rollout() == null ? null : new Rollout(r.rollout().percent(), r.rollout().bucketBy());
      Object raw = r.value().raw();
      if (raw == null) {
        throw new HttpException(400, "VALIDATION", "rule value is required");
      }
      out.add(new Rule(r.id().trim(), cs, ro, raw));
    }
    return List.copyOf(out);
  }

  private static HttpException mapException(FlagException e) {
    String msg = e.getMessage() != null ? e.getMessage() : e.kind().name();
    return switch (e.kind()) {
      case NOT_FOUND -> new HttpException(404, "FLAG_NOT_FOUND", msg);
      case LOCKED -> new HttpException(403, "FLAG_LOCKED", msg);
      case OPERATORS_ONLY -> new HttpException(403, "FLAG_OPERATORS_ONLY", msg);
      case VALIDATION -> new HttpException(400, "VALIDATION", msg);
      case CONFLICT -> new HttpException(409, "CONFLICT", msg);
      case READ_ONLY -> new HttpException(501, "FLAGS_READ_ONLY", msg);
      case UNAVAILABLE -> new HttpException(503, "FLAGS_UNAVAILABLE", msg);
    };
  }
}
