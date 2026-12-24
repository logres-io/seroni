package io.logres.seroni.flowcatalyst;

import io.logres.seroni.context.Context;
import io.logres.seroni.flags.FlagDefinition;
import io.logres.seroni.flags.FlagException;
import io.logres.seroni.flags.FlagManager;
import io.logres.seroni.flags.FlagModel.Clause;
import io.logres.seroni.flags.FlagModel.ClientOverride;
import io.logres.seroni.flags.FlagModel.ClientOverrideInput;
import io.logres.seroni.flags.FlagModel.FlagSnapshot;
import io.logres.seroni.flags.FlagModel.FlagState;
import io.logres.seroni.flags.FlagModel.ManagedFlag;
import io.logres.seroni.flags.FlagModel.Op;
import io.logres.seroni.flags.FlagModel.Rollout;
import io.logres.seroni.flags.FlagModel.Rule;
import io.logres.seroni.flags.FlagModel.UpdateFlagInput;
import io.logres.seroni.flags.Flags;
import io.logres.seroni.flags.SnapshotSource;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.locks.ReentrantReadWriteLock;
import java.util.function.BooleanSupplier;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * The {@code platform} feature-flags driver (flags contract section 5):
 *
 * <pre>{@code
 * Flags.builder(boot, declared)
 *     .driver(PlatformFlags.driver(fc.client()))
 *     .build()
 * }</pre>
 *
 * <p>Loads snapshots via conditional GET ({@code If-None-Match} / {@code 304}) from {@code
 * GET /api/applications/{app}/flags/snapshot}, streams live invalidations over SSE ({@code
 * GET /api/applications/{app}/flags/watch}) with automatic fallback polling, and proxies admin
 * mutations forwarding {@code X-On-Behalf-Of} from {@link Context}.
 */
public final class PlatformFlags {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  private PlatformFlags() {}

  /** Linear boot driver factory backed by the given {@link PlatformClient}. */
  public static Flags.BootDriverFactory driver(PlatformClient client) {
    return (boot, definitions) -> {
      if (!client.isEnabled()) {
        throw new IllegalStateException("the logres module is disabled (logres.enabled)");
      }
      PlatformFlagsDriver drv = new PlatformFlagsDriver(client, definitions, boot.clock());
      return new Flags.Driver(drv, drv, "platform");
    };
  }

  /** Syncs declared flags as {@link DefinitionSync.Category#FLAGS}. */
  static CategoryResult syncCategory(
      PlatformClient client, List<FlagDefinition> defs, DefinitionSync.Mode mode) {
    if (defs.isEmpty()) {
      return new CategoryResult(
          DefinitionSync.Category.FLAGS, CategoryResult.Outcome.SKIPPED, 0, 0, 0, 0, List.of(), null);
    }
    List<String> keys = defs.stream().map(FlagDefinition::key).toList();
    if (mode == DefinitionSync.Mode.DRY_RUN) {
      return new CategoryResult(
          DefinitionSync.Category.FLAGS,
          CategoryResult.Outcome.WOULD_SYNC,
          keys.size(),
          0,
          0,
          0,
          keys,
          null);
    }
    try {
      JsonNode resp = syncDefinitionsCall(client, defs);
      int created = resp.path("created").asInt(0);
      int updated = resp.path("updated").asInt(0);
      int orphaned = resp.path("orphaned").asInt(0);
      List<String> syncedKeys = new ArrayList<>();
      JsonNode sk = resp.get("syncedKeys");
      if (sk != null && sk.isArray()) {
        for (JsonNode n : sk) {
          if (n.isString()) {
            syncedKeys.add(n.asString());
          }
        }
      }
      String msg = orphaned > 0 ? orphaned + " orphaned" : null;
      return new CategoryResult(
          DefinitionSync.Category.FLAGS,
          CategoryResult.Outcome.SYNCED,
          keys.size(),
          created,
          updated,
          0,
          syncedKeys.isEmpty() ? keys : syncedKeys,
          msg);
    } catch (RuntimeException e) {
      String msg = e.getMessage();
      return new CategoryResult(
          DefinitionSync.Category.FLAGS,
          CategoryResult.Outcome.FAILED,
          keys.size(),
          0,
          0,
          0,
          List.of(),
          msg == null ? e.getClass().getSimpleName() : msg);
    }
  }

  private static JsonNode syncDefinitionsCall(PlatformClient client, List<FlagDefinition> defs) {
    List<Map<String, Object>> items = new ArrayList<>(defs.size());
    for (FlagDefinition d : defs) {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("key", d.key());
      m.put("valueType", d.valueType().name());
      if (!d.allowedValues().isEmpty()) {
        m.put("allowedValues", d.allowedValues());
      }
      m.put("defaultValue", d.defaultAny());
      if (!d.description().isEmpty()) {
        m.put("description", d.description());
      }
      m.put("lifecycle", d.lifecycle().name());
      m.put("governance", d.governance().name());
      if (d.exposeToClient()) {
        m.put("exposeToClient", true);
      }
      if (d.reviewAfter() != null) {
        m.put("reviewAfter", d.reviewAfter().toString());
      }
      items.add(m);
    }
    return client.http().call("POST", client.appPath() + "/flags/sync", Map.of(), Map.of("flags", items));
  }

  private static final class PlatformFlagsDriver implements SnapshotSource, FlagManager {

    private final PlatformClient client;
    private final List<FlagDefinition> defs;
    private final InstantSource clock;

    private final ReentrantReadWriteLock lock = new ReentrantReadWriteLock();
    private volatile String lastRev = "";
    private volatile FlagSnapshot lastSnap = new FlagSnapshot(null, "", List.of());
    private volatile Instant lastLoaded = Instant.EPOCH;

    PlatformFlagsDriver(PlatformClient client, List<FlagDefinition> defs, InstantSource clock) {
      this.client = client;
      this.defs = List.copyOf(defs);
      this.clock = clock;
    }

    @Override
    public Optional<FlagSnapshot> load(@Nullable String sinceRevision) {
      String ifNoneMatch = null;
      if (sinceRevision != null && !sinceRevision.isEmpty()) {
        String trimmed = stripQuotes(sinceRevision);
        if (!trimmed.isEmpty()) {
          ifNoneMatch = "\"" + trimmed + "\"";
        }
      }
      PlatformHttp.ConditionalResponse resp;
      try {
        resp = client.http().getConditional(client.appPath() + "/flags/snapshot", ifNoneMatch);
      } catch (PlatformException e) {
        throw mapError(e);
      }
      if (resp.status() == 304) {
        return Optional.empty();
      }
      JsonNode body = resp.body();
      if (body == null || body.isMissingNode() || !body.isObject()) {
        throw new FlagException(FlagException.Kind.UNAVAILABLE, "invalid platform flag snapshot response");
      }
      FlagSnapshot snap = parseSnapshot(body, resp.etag());
      for (FlagState st : snap.flags()) {
        for (Map.Entry<String, ClientOverride> e : st.clientOverrides().entrySet()) {
          String ident = e.getValue().clientIdentifier();
          if (ident != null && !ident.isEmpty()) {
            client.learnClient(ident, e.getKey());
          }
        }
      }
      lock.writeLock().lock();
      try {
        this.lastRev = snap.revision();
        this.lastSnap = snap;
        this.lastLoaded = clock.instant();
      } finally {
        lock.writeLock().unlock();
      }
      return Optional.of(snap);
    }

    @Override
    public boolean watch(BooleanSupplier running, Runnable onChange) {
      HttpResponse<InputStream> response;
      try {
        response = client.http().openStream(client.appPath() + "/flags/watch");
      } catch (RuntimeException e) {
        throw mapError(e);
      }
      try (InputStream in = response.body();
          BufferedReader reader = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
        String eventName = "";
        StringBuilder data = new StringBuilder();
        String line;
        while (running.getAsBoolean() && (line = reader.readLine()) != null) {
          if (line.isEmpty()) {
            if (!data.isEmpty()) {
              handleSseEvent(eventName, data.toString(), onChange);
              data.setLength(0);
            }
            eventName = "";
            continue;
          }
          if (line.startsWith(":")) {
            continue;
          }
          if (line.startsWith("event:")) {
            eventName = line.substring("event:".length()).strip();
          } else if (line.startsWith("data:")) {
            if (!data.isEmpty()) {
              data.append('\n');
            }
            data.append(line.substring("data:".length()).strip());
          }
        }
        return true;
      } catch (IOException e) {
        if (!running.getAsBoolean()) {
          return true;
        }
        throw FlagException.unavailable("flag watch stream ended", e);
      }
    }

    private void handleSseEvent(String eventName, String payload, Runnable onChange) {
      if (!eventName.isEmpty() && !eventName.equals("rev")) {
        return;
      }
      try {
        JsonNode node = JSON.readTree(payload);
        JsonNode revNode = node.get("revision");
        String rev = revNode != null && revNode.isString() ? revNode.asString() : "";
        if (rev.isEmpty() || !rev.equals(this.lastRev)) {
          onChange.run();
        }
      } catch (RuntimeException ignored) {
        onChange.run();
      }
    }

    @Override
    public void syncDefinitions(List<FlagDefinition> definitions) {
      try {
        syncDefinitionsCall(client, definitions);
      } catch (RuntimeException e) {
        throw mapError(e);
      }
    }

    @Override
    public List<ManagedFlag> listFlags() {
      load(lastRev);
      FlagSnapshot snap;
      Instant updatedAt;
      lock.readLock().lock();
      try {
        snap = this.lastSnap;
        updatedAt = this.lastLoaded;
      } finally {
        lock.readLock().unlock();
      }
      Map<String, FlagState> byKey = new LinkedHashMap<>();
      for (FlagState st : snap.flags()) {
        byKey.put(st.key(), st);
      }
      List<ManagedFlag> out = new ArrayList<>();
      Set<String> seen = new java.util.HashSet<>();
      for (FlagDefinition def : defs) {
        seen.add(def.key());
        FlagState st =
            byKey.getOrDefault(
                def.key(),
                new FlagState(def.key(), def.valueType(), false, null, "", List.of(), Map.of()));
        out.add(new ManagedFlag(def, true, st, 0L, updatedAt));
      }
      for (FlagState st : snap.flags()) {
        if (seen.contains(st.key())) {
          continue;
        }
        FlagDefinition synthetic =
            st.valueType() == FlagDefinition.ValueType.BOOL
                ? new FlagDefinition(
                    st.key(),
                    FlagDefinition.ValueType.BOOL,
                    List.of(),
                    false,
                    "",
                    "",
                    FlagDefinition.Lifecycle.RELEASE,
                    FlagDefinition.Governance.OPERATORS_ONLY,
                    false,
                    null)
                : new FlagDefinition(
                    st.key(),
                    FlagDefinition.ValueType.ENUM,
                    List.of(st.defaultValue() instanceof String s ? s : "unknown"),
                    false,
                    st.defaultValue() instanceof String s ? s : "unknown",
                    "",
                    FlagDefinition.Lifecycle.RELEASE,
                    FlagDefinition.Governance.OPERATORS_ONLY,
                    false,
                    null);
        out.add(new ManagedFlag(synthetic, false, st, 0L, updatedAt));
      }
      return out;
    }

    @Override
    public ManagedFlag getFlag(String key) {
      for (ManagedFlag mf : listFlags()) {
        if (mf.definition().key().equals(key)) {
          return mf;
        }
      }
      throw FlagException.notFound(key);
    }

    @Override
    public ManagedFlag updateFlag(Context context, String key, UpdateFlagInput input) {
      Map<String, Object> body = new LinkedHashMap<>();
      if (input.killed() != null) {
        body.put("killed", input.killed());
      }
      if (input.clearDefault()) {
        body.put("clearDefaultOverride", true);
      } else if (input.setDefault() && input.defaultValue() != null) {
        body.put("defaultOverride", input.defaultValue());
      }
      if (input.setRules()) {
        body.put("rules", encodeRules(input.rules()));
      }
      String path = client.appPath() + "/flags/" + PlatformHttp.enc(key);
      try {
        client.http().call("PATCH", path, Map.of(), body, onBehalfHeaders(context));
      } catch (RuntimeException e) {
        throw mapError(e);
      }
      return reloadOne(key);
    }

    @Override
    public ManagedFlag setClientOverride(
        Context context, String key, String clientId, ClientOverrideInput input) {
      Map<String, Object> body = new LinkedHashMap<>();
      if (input.clearValue()) {
        body.put("clearValue", true);
      } else if (input.setValue() && input.value() != null) {
        body.put("value", input.value());
      }
      if (input.setSubRules()) {
        body.put("subRules", encodeRules(input.subRules()));
      }
      if (input.locked() != null) {
        body.put("locked", input.locked());
      }
      String path =
          client.appPath() + "/flags/" + PlatformHttp.enc(key) + "/clients/" + PlatformHttp.enc(clientId);
      try {
        client.http().call("PUT", path, Map.of(), body, onBehalfHeaders(context));
      } catch (RuntimeException e) {
        throw mapError(e);
      }
      return reloadOne(key);
    }

    @Override
    public ManagedFlag deleteClientOverride(Context context, String key, String clientId, boolean asClient) {
      // the platform makes the check of asClient itself, for every change made on behalf of somebody
      String path =
          client.appPath() + "/flags/" + PlatformHttp.enc(key) + "/clients/" + PlatformHttp.enc(clientId);
      try {
        client.http().call("DELETE", path, Map.of(), null, onBehalfHeaders(context));
      } catch (RuntimeException e) {
        throw mapError(e);
      }
      return reloadOne(key);
    }

    @Override
    public void deleteOrphan(Context context, String key) {
      String path = client.appPath() + "/flags/" + PlatformHttp.enc(key);
      try {
        client.http().call("DELETE", path, Map.of(), null, onBehalfHeaders(context));
      } catch (RuntimeException e) {
        throw mapError(e);
      }
      try {
        load(null);
      } catch (RuntimeException ignored) {
        // best-effort refresh after delete
      }
    }

    private ManagedFlag reloadOne(String key) {
      load(null);
      return getFlag(key);
    }

    private static Map<String, String> onBehalfHeaders(Context context) {
      if (context.principal() == null) {
        return Map.of();
      }
      return PlatformClient.behalfHeaders(context.principal().value());
    }
  }

  private static FlagSnapshot parseSnapshot(JsonNode root, @Nullable String etag) {
    String app = root.has("application") && root.get("application").isString() ? root.get("application").asString() : null;
    String rev = root.has("revision") && root.get("revision").isString() ? root.get("revision").asString() : "";
    if (rev.isEmpty() && etag != null) {
      String cleaned = etag.startsWith("W/") ? etag.substring(2) : etag;
      rev = stripQuotes(cleaned);
    }
    List<FlagState> states = new ArrayList<>();
    JsonNode flagsNode = root.get("flags");
    if (flagsNode != null && flagsNode.isArray()) {
      for (JsonNode fn : flagsNode) {
        String key = fn.path("key").asString("");
        if (key.isEmpty()) {
          continue;
        }
        String vtRaw = fn.path("valueType").asString("BOOL");
        FlagDefinition.ValueType vt =
            "ENUM".equals(vtRaw) ? FlagDefinition.ValueType.ENUM : FlagDefinition.ValueType.BOOL;
        boolean killed = fn.path("killed").asBoolean(false);
        Object defaultValue = decodeValue(fn.get("defaultValue"));
        String salt = fn.path("salt").asString("");
        List<Rule> rules = parseRules(fn.get("rules"));
        Map<String, ClientOverride> overrides = new LinkedHashMap<>();
        JsonNode ovsNode = fn.get("clientOverrides");
        if (ovsNode != null && ovsNode.isObject()) {
          for (Map.Entry<String, JsonNode> entry : ovsNode.properties()) {
            JsonNode ovn = entry.getValue();
            String ident =
                ovn.has("clientIdentifier") && ovn.get("clientIdentifier").isString()
                    ? ovn.get("clientIdentifier").asString()
                    : null;
            boolean locked = ovn.path("locked").asBoolean(false);
            Object val = decodeValue(ovn.get("value"));
            List<Rule> subRules = parseRules(ovn.get("subRules"));
            overrides.put(entry.getKey(), new ClientOverride(ident, locked, val, subRules));
          }
        }
        states.add(new FlagState(key, vt, killed, defaultValue, salt, rules, overrides));
      }
    }
    return new FlagSnapshot(app, rev, states);
  }

  private static List<Rule> parseRules(@Nullable JsonNode node) {
    if (node == null || !node.isArray()) {
      return List.of();
    }
    List<Rule> out = new ArrayList<>();
    for (JsonNode rn : node) {
      String id = rn.path("id").asString("");
      List<Clause> clauses = new ArrayList<>();
      JsonNode cnList = rn.get("clauses");
      if (cnList != null && cnList.isArray()) {
        for (JsonNode cn : cnList) {
          String attr = cn.path("attribute").asString("");
          Op op = Op.parse(cn.path("op").asString(""));
          if (op == null) {
            continue;
          }
          List<String> vals = new ArrayList<>();
          JsonNode vn = cn.get("values");
          if (vn != null && vn.isArray()) {
            for (JsonNode v : vn) {
              if (v.isString()) {
                vals.add(v.asString());
              }
            }
          }
          clauses.add(new Clause(attr, op, vals));
        }
      }
      Rollout rollout = null;
      JsonNode roNode = rn.get("rollout");
      if (roNode != null && roNode.isObject()) {
        int pct = roNode.path("percent").asInt(0);
        String bucketBy =
            roNode.has("bucketBy") && roNode.get("bucketBy").isString()
                ? roNode.get("bucketBy").asString()
                : null;
        rollout = new Rollout(pct, bucketBy);
      }
      Object val = decodeValue(rn.get("value"));
      if (val != null) {
        out.add(new Rule(id, clauses, rollout, val));
      }
    }
    return out;
  }

  private static List<Map<String, Object>> encodeRules(List<Rule> rules) {
    List<Map<String, Object>> out = new ArrayList<>(rules.size());
    for (Rule r : rules) {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("id", r.id());
      List<Map<String, Object>> clauses = new ArrayList<>(r.clauses().size());
      for (Clause c : r.clauses()) {
        Map<String, Object> cm = new LinkedHashMap<>();
        cm.put("attribute", c.attribute());
        cm.put("op", c.op().wire());
        cm.put("values", c.values());
        clauses.add(cm);
      }
      m.put("clauses", clauses);
      if (r.rollout() != null) {
        Map<String, Object> rm = new LinkedHashMap<>();
        rm.put("percent", r.rollout().percent());
        if (r.rollout().bucketBy() != null && !r.rollout().bucketBy().isEmpty()) {
          rm.put("bucketBy", r.rollout().bucketBy());
        }
        m.put("rollout", rm);
      }
      m.put("value", r.value());
      out.add(m);
    }
    return out;
  }

  private static @Nullable Object decodeValue(@Nullable JsonNode n) {
    if (n == null || n.isNull() || n.isMissingNode()) {
      return null;
    }
    if (n.isBoolean()) {
      return n.asBoolean();
    }
    if (n.isString()) {
      return n.asString();
    }
    return n.asString();
  }

  private static String stripQuotes(String s) {
    String out = s.strip();
    if (out.length() >= 2 && out.startsWith("\"") && out.endsWith("\"")) {
      return out.substring(1, out.length() - 1);
    }
    return out;
  }

  private static FlagException mapError(RuntimeException e) {
    if (e instanceof FlagException fe) {
      return fe;
    }
    if (e instanceof PlatformException pe) {
      String code = pe.code() == null ? "" : pe.code().toUpperCase(Locale.ROOT);
      String msg = pe.serverMessage() != null ? pe.serverMessage() : (pe.getMessage() != null ? pe.getMessage() : "platform error");
      return switch (code) {
        case "FLAG_LOCKED", "LOCKED" -> FlagException.locked(msg);
        case "FLAG_OPERATORS_ONLY", "FLAG_LOCK_OPERATORS_ONLY", "OPERATORS_ONLY" ->
            FlagException.operatorsOnly(msg);
        default -> switch (pe.kind()) {
          case NOT_FOUND -> new FlagException(FlagException.Kind.NOT_FOUND, msg, pe);
          case FORBIDDEN -> FlagException.operatorsOnly(msg);
          case REJECTED ->
              pe.status() == 409
                  ? new FlagException(FlagException.Kind.CONFLICT, msg, pe)
                  : FlagException.validation(msg);
          case OTHER -> FlagException.unavailable(msg, pe);
        };
      };
    }
    String msg = e.getMessage();
    return FlagException.unavailable(msg == null ? e.getClass().getSimpleName() : msg, e);
  }
}
