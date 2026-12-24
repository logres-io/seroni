package io.logres.seroni.flags.redis;

import io.logres.seroni.context.Context;
import io.logres.seroni.flags.FlagDefinition;
import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagDefinition.Lifecycle;
import io.logres.seroni.flags.FlagDefinition.ValueType;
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
import io.logres.seroni.flags.SnapshotSource;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;
import java.util.function.UnaryOperator;
import org.jspecify.annotations.Nullable;
import redis.clients.jedis.JedisPubSub;
import redis.clients.jedis.RedisClient;
import redis.clients.jedis.exceptions.JedisException;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;

/**
 * Redis feature-flag store implementing {@link SnapshotSource} and {@link FlagManager} using hash
 * {@code <prefix>flags}, revision counter {@code <prefix>rev}, and Pub/Sub {@code <prefix>changed}
 * (key-compatible with Go {@code flagsredis}).
 *
 * <p>A write goes through only while the revision is the one its records were read at, and is
 * otherwise read and made again, so a start-up sync cannot undo what an operator changed meanwhile.
 */
public final class RedisFlagStore implements SnapshotSource, FlagManager {

  private static final ObjectMapper MAPPER =
      JsonMapper.builder().disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES).build();

  /** How often one write is made again because others wrote in between. */
  private static final int MAX_WRITE_ATTEMPTS = 25;

  /**
   * Writes only while the revision is still ARGV[1]. ARGV[2] is the number of field and value pairs
   * that follow; the rest are fields to delete.
   */
  private static final String COMMIT =
      """
      if (redis.call('GET', KEYS[2]) or '0') ~= ARGV[1] then return 0 end
      local last = 2 + 2 * tonumber(ARGV[2])
      for i = 3, last, 2 do redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 1]) end
      for i = last + 1, #ARGV do redis.call('HDEL', KEYS[1], ARGV[i]) end
      local rev = redis.call('INCR', KEYS[2])
      redis.call('PUBLISH', KEYS[3], tostring(rev))
      return rev
      """;

  /** The records one write sets and the keys it deletes. */
  private record Updates(Map<String, String> set, List<String> del) {}

  private final RedisClient client;
  private final String hashKey;
  private final String revKey;
  private final String channel;
  private final InstantSource clock;

  public RedisFlagStore(RedisClient client, String prefix, InstantSource clock) {
    String p = prefix.isEmpty() ? RedisFlagStores.DEFAULT_PREFIX : prefix;
    this.client = client;
    this.hashKey = p + "flags";
    this.revKey = p + "rev";
    this.channel = p + "changed";
    this.clock = clock;
  }

  @Override
  public Optional<FlagSnapshot> load(@Nullable String sinceRevision) {
    try {
      String rev = client.get(revKey);
      if (rev == null) {
        rev = "0";
      }
      if (sinceRevision != null && !sinceRevision.isEmpty() && sinceRevision.equals(rev)) {
        return Optional.empty();
      }
      List<FlagState> states = listFlags().stream().map(ManagedFlag::state).toList();
      return Optional.of(new FlagSnapshot(null, rev, states));
    } catch (JedisException e) {
      throw FlagException.unavailable("flagsredis: load failed", e);
    }
  }

  @Override
  public boolean watch(BooleanSupplier running, Runnable onChange) {
    JedisPubSub listener =
        new JedisPubSub() {
          @Override
          public void onSubscribe(String ch, int subscribedChannels) {
            onChange.run();
          }

          @Override
          public void onMessage(String ch, String message) {
            if (!running.getAsBoolean()) {
              unsubscribe();
              return;
            }
            onChange.run();
          }
        };
    Thread stopper =
        Thread.ofVirtual()
            .name("fw-flags-redis-stopper")
            .start(
                () -> {
                  while (running.getAsBoolean()) {
                    try {
                      Thread.sleep(100);
                    } catch (InterruptedException e) {
                      Thread.currentThread().interrupt();
                      break;
                    }
                  }
                  try {
                    listener.unsubscribe();
                  } catch (RuntimeException ignored) {
                    // Best-effort close on shutdown
                  }
                });
    try {
      client.subscribe(listener, channel);
      return true;
    } catch (JedisException e) {
      if (!running.getAsBoolean()) {
        return true;
      }
      throw FlagException.unavailable("flagsredis: subscribe failed", e);
    } finally {
      stopper.interrupt();
    }
  }

  @Override
  public void syncDefinitions(List<FlagDefinition> definitions) {
    write(() -> new Updates(declared(definitions), List.of()));
  }

  /** Every record the definitions change: what the code decides is new, all else is as stored. */
  private Map<String, String> declared(List<FlagDefinition> definitions) {
    Map<String, ManagedFlag> existing = loadAllMap();
    Instant now = clock.instant();
    Set<String> seen = new HashSet<>();
    Map<String, String> updates = new LinkedHashMap<>();

    for (FlagDefinition d : definitions) {
      seen.add(d.key());
      ManagedFlag prev = existing.get(d.key());
      ManagedFlag next;
      if (prev == null) {
        FlagState st = new FlagState(d.key(), d.valueType(), false, null, d.key(), List.of(), Map.of());
        next = new ManagedFlag(d, true, st, 1, now);
      } else {
        FlagState st =
            new FlagState(
                d.key(),
                d.valueType(),
                prev.state().killed(),
                prev.state().defaultValue(),
                prev.state().salt(),
                prev.state().rules(),
                prev.state().clientOverrides());
        next = new ManagedFlag(d, true, st, prev.version(), now);
      }
      updates.put(d.key(), encodeManaged(next));
    }

    for (Map.Entry<String, ManagedFlag> e : existing.entrySet()) {
      if (!seen.contains(e.getKey()) && e.getValue().inCode()) {
        ManagedFlag prev = e.getValue();
        updates.put(e.getKey(), encodeManaged(new ManagedFlag(prev.definition(), false, prev.state(), prev.version(), now)));
      }
    }
    return updates;
  }

  @Override
  public List<ManagedFlag> listFlags() {
    try {
      return loadAllMap().values().stream()
          .sorted(Comparator.comparing(m -> m.definition().key()))
          .toList();
    } catch (JedisException e) {
      throw FlagException.unavailable("flagsredis: listFlags failed", e);
    }
  }

  @Override
  public ManagedFlag getFlag(String key) {
    try {
      String raw = client.hget(hashKey, key);
      if (raw == null) {
        throw FlagException.notFound(key);
      }
      return decodeManaged(raw);
    } catch (JedisException e) {
      throw FlagException.unavailable("flagsredis: getFlag failed", e);
    }
  }

  @Override
  public ManagedFlag updateFlag(Context context, String key, UpdateFlagInput in) {
    return change(key, mf -> {
      if (in.setDefault() && !mf.definition().validateValue(in.defaultValue())) {
        throw FlagException.validation("invalid default value for '" + key + "'");
      }
      if (in.setRules()) {
        for (Rule r : in.rules()) {
          r.validate(mf.definition());
        }
      }
      FlagState old = mf.state();
      boolean killed = in.killed() != null ? in.killed() : old.killed();
      @Nullable Object defVal = in.clearDefault() ? null : (in.setDefault() ? in.defaultValue() : old.defaultValue());
      List<Rule> rules = in.setRules() ? in.rules() : old.rules();
      FlagState nextState = new FlagState(old.key(), old.valueType(), killed, defVal, old.salt(), rules, old.clientOverrides());
      return new ManagedFlag(mf.definition(), mf.inCode(), nextState, mf.version() + 1, clock.instant());
    });
  }

  @Override
  public ManagedFlag setClientOverride(Context context, String key, String clientId, ClientOverrideInput in) {
    if (clientId.isBlank()) {
      throw FlagException.validation("clientId is required");
    }
    return change(key, mf -> {
      if (in.setValue() && !mf.definition().validateValue(in.value())) {
        throw FlagException.validation("invalid override value for '" + key + "'");
      }
      if (in.setSubRules()) {
        for (Rule r : in.subRules()) {
          r.validate(mf.definition());
        }
      }
      Map<String, ClientOverride> overrides = new LinkedHashMap<>(mf.state().clientOverrides());
      ClientOverride prev = overrides.get(clientId);
      if (in.asClient()) {
        FlagManager.requireClientMayChange(mf.definition(), prev);
      }
      @Nullable String alias = in.clientIdentifier() != null ? in.clientIdentifier() : (prev == null ? null : prev.clientIdentifier());
      boolean locked = in.locked() != null ? in.locked() : (prev != null && prev.locked());
      @Nullable Object val = in.clearValue() ? null : (in.setValue() ? in.value() : (prev == null ? null : prev.value()));
      List<Rule> subRules = in.setSubRules() ? in.subRules() : (prev == null ? List.of() : prev.subRules());
      overrides.put(clientId, new ClientOverride(alias, locked, val, subRules));
      FlagState old = mf.state();
      FlagState nextState = new FlagState(old.key(), old.valueType(), old.killed(), old.defaultValue(), old.salt(), old.rules(), overrides);
      return new ManagedFlag(mf.definition(), mf.inCode(), nextState, mf.version() + 1, clock.instant());
    });
  }

  @Override
  public ManagedFlag deleteClientOverride(Context context, String key, String clientId, boolean asClient) {
    return change(key, mf -> {
      Map<String, ClientOverride> overrides = new LinkedHashMap<>(mf.state().clientOverrides());
      if (asClient) {
        FlagManager.requireClientMayChange(mf.definition(), overrides.get(clientId));
      }
      overrides.remove(clientId);
      FlagState old = mf.state();
      FlagState nextState = new FlagState(old.key(), old.valueType(), old.killed(), old.defaultValue(), old.salt(), old.rules(), overrides);
      return new ManagedFlag(mf.definition(), mf.inCode(), nextState, mf.version() + 1, clock.instant());
    });
  }

  @Override
  public void deleteOrphan(Context context, String key) {
    write(() -> {
      ManagedFlag mf = getFlag(key);
      if (mf.inCode()) {
        throw FlagException.validation("cannot delete flag '" + key + "' still declared in code");
      }
      return new Updates(Map.of(), List.of(key));
    });
  }

  private Map<String, ManagedFlag> loadAllMap() {
    Map<String, String> raw = client.hgetAll(hashKey);
    Map<String, ManagedFlag> out = new LinkedHashMap<>();
    if (raw != null) {
      for (Map.Entry<String, String> e : raw.entrySet()) {
        out.put(e.getKey(), decodeManaged(e.getValue()));
      }
    }
    return out;
  }

  /** Reads one flag and writes back what {@code edit} makes of it. */
  private ManagedFlag change(String key, UnaryOperator<ManagedFlag> edit) {
    AtomicReference<@Nullable ManagedFlag> changed = new AtomicReference<>();
    write(
        () -> {
          ManagedFlag next = edit.apply(getFlag(key));
          changed.set(next);
          return new Updates(Map.of(key, encodeManaged(next)), List.of());
        });
    return Objects.requireNonNull(changed.get());
  }

  /**
   * Makes one change of the store. {@code work} reads what it needs and answers what to write; it
   * runs again when another writer raised the revision meanwhile, so it must have no effect of its
   * own.
   */
  private void write(Supplier<Updates> work) {
    try {
      for (int attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
        // The revision first: a write after this line makes the commit refuse.
        String rev = client.get(revKey);
        Updates updates = work.get();
        List<String> args = new ArrayList<>();
        args.add(rev == null ? "0" : rev);
        args.add(Integer.toString(updates.set().size()));
        updates.set().forEach((k, v) -> {
          args.add(k);
          args.add(v);
        });
        args.addAll(updates.del());
        Object done = client.eval(COMMIT, List.of(hashKey, revKey, channel), args);
        if (!Long.valueOf(0).equals(done)) {
          return;
        }
        Thread.sleep(ThreadLocalRandom.current().nextLong(2L * attempt + 1));
      }
    } catch (JedisException e) {
      throw FlagException.unavailable("flagsredis: write failed", e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw FlagException.unavailable("flagsredis: write interrupted", e);
    }
    throw FlagException.unavailable("flagsredis: others changed the flags the whole time", new IllegalStateException(MAX_WRITE_ATTEMPTS + " attempts"));
  }

  private static String encodeManaged(ManagedFlag m) {
    Map<String, Object> rec = new LinkedHashMap<>();
    FlagDefinition d = m.definition();
    rec.put("key", d.key());
    rec.put("valueType", d.valueType().name());
    if (!d.allowedValues().isEmpty()) {
      rec.put("allowedValues", d.allowedValues());
    }
    if (d.defaultBool()) {
      rec.put("defaultBool", true);
    }
    if (!d.defaultEnum().isEmpty()) {
      rec.put("defaultEnum", d.defaultEnum());
    }
    if (!d.description().isEmpty()) {
      rec.put("description", d.description());
    }
    rec.put("lifecycle", d.lifecycle().name());
    rec.put("governance", d.governance().name());
    if (d.exposeToClient()) {
      rec.put("exposeToClient", true);
    }
    if (d.reviewAfter() != null) {
      rec.put("reviewAfter", d.reviewAfter());
    }
    rec.put("inCode", m.inCode());
    rec.put("killed", m.state().killed());
    if (m.state().defaultValue() != null) {
      rec.put("defaultValue", m.state().defaultValue());
    }
    rec.put("salt", m.state().salt());
    if (!m.state().rules().isEmpty()) {
      rec.put("rules", rulesToList(m.state().rules()));
    }
    if (!m.state().clientOverrides().isEmpty()) {
      Map<String, Object> ovs = new LinkedHashMap<>();
      for (Map.Entry<String, ClientOverride> e : m.state().clientOverrides().entrySet()) {
        Map<String, Object> om = new LinkedHashMap<>();
        ClientOverride ov = e.getValue();
        if (ov.clientIdentifier() != null) {
          om.put("clientIdentifier", ov.clientIdentifier());
        }
        if (ov.locked()) {
          om.put("locked", true);
        }
        if (ov.value() != null) {
          om.put("value", ov.value());
        }
        if (!ov.subRules().isEmpty()) {
          om.put("subRules", rulesToList(ov.subRules()));
        }
        ovs.put(e.getKey(), om);
      }
      rec.put("overrides", ovs);
    }
    rec.put("version", m.version());
    rec.put("updatedAt", m.updatedAt().toString());
    return MAPPER.writeValueAsString(rec);
  }

  private static List<Map<String, Object>> rulesToList(List<Rule> rules) {
    List<Map<String, Object>> out = new ArrayList<>(rules.size());
    for (Rule r : rules) {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("id", r.id());
      List<Map<String, Object>> cs = new ArrayList<>();
      for (Clause c : r.clauses()) {
        cs.add(Map.of("attribute", c.attribute(), "op", c.op().wire(), "values", c.values()));
      }
      m.put("clauses", cs);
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

  private static ManagedFlag decodeManaged(String json) {
    JsonNode n = MAPPER.readTree(json);
    String key = n.get("key").asString();
    ValueType vt = ValueType.valueOf(n.get("valueType").asString());
    List<String> allowed = new ArrayList<>();
    if (n.has("allowedValues") && n.get("allowedValues").isArray()) {
      for (JsonNode a : n.get("allowedValues")) {
        allowed.add(a.asString());
      }
    }
    boolean defBool = n.has("defaultBool") && n.get("defaultBool").asBoolean();
    String defEnum = n.has("defaultEnum") && !n.get("defaultEnum").isNull() ? n.get("defaultEnum").asString() : "";
    String desc = n.has("description") && !n.get("description").isNull() ? n.get("description").asString() : "";
    Lifecycle lc = Lifecycle.valueOf(n.get("lifecycle").asString());
    Governance gov = Governance.valueOf(n.get("governance").asString());
    boolean expose = n.has("exposeToClient") && n.get("exposeToClient").asBoolean();
    @Nullable String reviewAfter = n.has("reviewAfter") && !n.get("reviewAfter").isNull() ? n.get("reviewAfter").asString() : null;
    boolean inCode = n.has("inCode") && n.get("inCode").asBoolean();
    boolean killed = n.has("killed") && n.get("killed").asBoolean();
    @Nullable Object defVal = n.has("defaultValue") ? scalar(n.get("defaultValue")) : null;
    String salt = n.has("salt") && !n.get("salt").isNull() ? n.get("salt").asString() : key;
    List<Rule> rules = parseRules(n.get("rules"));
    Map<String, ClientOverride> overrides = new LinkedHashMap<>();
    if (n.has("overrides") && n.get("overrides").isObject()) {
      n.get("overrides")
          .properties()
          .forEach(
              e -> {
                JsonNode ov = e.getValue();
                @Nullable String alias = ov.has("clientIdentifier") && !ov.get("clientIdentifier").isNull() ? ov.get("clientIdentifier").asString() : null;
                boolean locked = ov.has("locked") && ov.get("locked").asBoolean();
                @Nullable Object val = ov.has("value") ? scalar(ov.get("value")) : null;
                overrides.put(e.getKey(), new ClientOverride(alias, locked, val, parseRules(ov.get("subRules"))));
              });
    }
    long version = n.has("version") ? n.get("version").asLong() : 1L;
    Instant updatedAt = n.has("updatedAt") && !n.get("updatedAt").isNull() ? Instant.parse(n.get("updatedAt").asString()) : Instant.EPOCH;
    FlagDefinition def = new FlagDefinition(key, vt, allowed, defBool, defEnum, desc, lc, gov, expose, reviewAfter);
    FlagState st = new FlagState(key, vt, killed, defVal, salt, rules, overrides);
    return new ManagedFlag(def, inCode, st, version, updatedAt);
  }

  private static List<Rule> parseRules(@Nullable JsonNode arr) {
    if (arr == null || !arr.isArray()) {
      return List.of();
    }
    List<Rule> out = new ArrayList<>();
    for (JsonNode r : arr) {
      List<Clause> clauses = new ArrayList<>();
      if (r.has("clauses") && r.get("clauses").isArray()) {
        for (JsonNode c : r.get("clauses")) {
          List<String> vals = new ArrayList<>();
          for (JsonNode v : c.get("values")) {
            vals.add(v.asString());
          }
          Op op = Op.parse(c.get("op").asString());
          if (op != null) {
            clauses.add(new Clause(c.get("attribute").asString(), op, vals));
          }
        }
      }
      @Nullable Rollout ro = null;
      if (r.has("rollout") && r.get("rollout").isObject()) {
        JsonNode rn = r.get("rollout");
        @Nullable String by = rn.has("bucketBy") && !rn.get("bucketBy").isNull() ? rn.get("bucketBy").asString() : null;
        ro = new Rollout(rn.get("percent").asInt(), by);
      }
      Object val = scalar(r.get("value"));
      if (val != null) {
        out.add(new Rule(r.get("id").asString(), clauses, ro, val));
      }
    }
    return out;
  }

  private static @Nullable Object scalar(@Nullable JsonNode n) {
    if (n == null || n.isNull()) {
      return null;
    }
    if (n.isBoolean()) {
      return n.asBoolean();
    }
    if (n.isString()) {
      return n.asString();
    }
    return n.toString();
  }
}
