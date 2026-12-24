package io.logres.seroni.flags.database;

import io.logres.seroni.context.Actor;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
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
import io.logres.seroni.usecase.AuditEntry;
import io.logres.seroni.usecase.OutboxWriter;
import io.logres.seroni.usecase.Tx;
import java.sql.Array;
import java.sql.Connection;
import java.sql.Date;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Instant;
import java.time.InstantSource;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.BooleanSupplier;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import org.postgresql.PGConnection;
import org.postgresql.PGNotification;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;

/**
 * PostgreSQL feature-flag store implementing {@link SnapshotSource} and {@link FlagManager} with
 * transactional {@code pg_notify('fw_flags_changed')} and {@code LISTEN}.
 */
public final class DatabaseFlagStore implements SnapshotSource, FlagManager {

  private static final String NOTIFY_CHANNEL = "fw_flags_changed";
  private static final ObjectMapper MAPPER =
      JsonMapper.builder().disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES).build();

  private final DataSource dataSource;
  private final InstantSource clock;
  private final @Nullable OutboxWriter outbox;
  private final String application;

  /** The entity type of the audit rows of flag changes; the entity id is the flag's key. */
  public static final String AUDIT_ENTITY_TYPE = "FeatureFlag";

  /** A store whose changes write no audit row. */
  public DatabaseFlagStore(DataSource dataSource, InstantSource clock) {
    this(dataSource, clock, null, "");
  }

  /**
   * A store that writes an audit row in the transaction of every change an operator or a client's
   * administrator makes: who, which flag, and what was asked for.
   *
   * @param dataSource the database, which must have the table {@code outbox_messages} when {@code
   *     outbox} is given
   * @param clock the clock
   * @param outbox writes the audit rows, or null for none
   * @param application the application the rows name
   */
  public DatabaseFlagStore(
      DataSource dataSource, InstantSource clock, @Nullable OutboxWriter outbox, String application) {
    this.dataSource = dataSource;
    this.clock = clock;
    this.outbox = outbox;
    this.application = application;
  }

  private void audit(Connection conn, Context cx, String key, String operation, @Nullable Map<String, Object> data)
      throws SQLException {
    if (outbox == null) {
      return;
    }
    Optional<Actor> actor = cx.findActor();
    outbox.writeAudit(
        Tx.of(conn),
        new AuditEntry(
            AUDIT_ENTITY_TYPE,
            key,
            operation,
            data,
            cx.findPrincipal().map(PrincipalId::value).orElse(null),
            clock.instant(),
            application,
            cx.correlationId().value(),
            cx.findApplication().map(ApplicationCode::value).orElse(application),
            cx.client(),
            actor.map(Actor::id).orElse(null),
            actor.map(Actor::type).orElse(null)));
  }

  /** The value as the platform reads it: JSON's null for one that was cleared. */
  private static Object orNull(@Nullable Object value) {
    return value == null ? MAPPER.nullNode() : value;
  }

  @Override
  public Optional<FlagSnapshot> load(@Nullable String sinceRevision) {
    try (Connection conn = dataSource.getConnection()) {
      long rev = 1L;
      try (PreparedStatement ps = conn.prepareStatement("SELECT revision FROM fw_feature_flag_revisions WHERE singleton = 1");
          ResultSet rs = ps.executeQuery()) {
        if (rs.next()) {
          rev = rs.getLong(1);
        }
      }
      String revStr = Long.toString(rev);
      if (sinceRevision != null && !sinceRevision.isEmpty() && sinceRevision.equals(revStr)) {
        return Optional.empty();
      }
      List<ManagedFlag> all = listFlags(conn);
      List<FlagState> states = all.stream().map(ManagedFlag::state).toList();
      return Optional.of(new FlagSnapshot(null, revStr, states));
    } catch (SQLException e) {
      throw FlagException.unavailable("flagsdb: load failed", e);
    }
  }

  @Override
  public boolean watch(BooleanSupplier running, Runnable onChange) {
    try (Connection conn = dataSource.getConnection();
        Statement stmt = conn.createStatement()) {
      stmt.execute("LISTEN " + NOTIFY_CHANNEL);
      PGConnection pgConn = conn.unwrap(PGConnection.class);
      onChange.run();
      while (running.getAsBoolean()) {
        PGNotification[] notes = pgConn.getNotifications(1000);
        if (notes != null && notes.length > 0) {
          onChange.run();
        }
      }
      return true;
    } catch (SQLException e) {
      if (!running.getAsBoolean()) {
        return true;
      }
      throw FlagException.unavailable("flagsdb: listen failed", e);
    }
  }

  @Override
  public void syncDefinitions(List<FlagDefinition> definitions) {
    Instant now = clock.instant();
    try (Connection conn = dataSource.getConnection()) {
      conn.setAutoCommit(false);
      try {
        List<String> keys = new ArrayList<>(definitions.size());
        String upsertSql =
            """
            INSERT INTO fw_feature_flags (
                flag_key, value_type, allowed_values, code_default, description,
                lifecycle, governance, expose_to_client, review_after, in_code, salt, updated_at
            ) VALUES (?, ?, ?::jsonb, ?::jsonb, ?, ?, ?, ?, ?, TRUE, ?, ?)
            ON CONFLICT (flag_key) DO UPDATE SET
                value_type       = EXCLUDED.value_type,
                allowed_values   = EXCLUDED.allowed_values,
                code_default     = EXCLUDED.code_default,
                description      = EXCLUDED.description,
                lifecycle        = EXCLUDED.lifecycle,
                governance       = EXCLUDED.governance,
                expose_to_client = EXCLUDED.expose_to_client,
                review_after     = EXCLUDED.review_after,
                in_code          = TRUE,
                updated_at       = EXCLUDED.updated_at
            """;
        try (PreparedStatement ps = conn.prepareStatement(upsertSql)) {
          for (FlagDefinition d : definitions) {
            keys.add(d.key());
            ps.setString(1, d.key());
            ps.setString(2, d.valueType().name());
            ps.setString(3, MAPPER.writeValueAsString(d.allowedValues()));
            ps.setString(4, MAPPER.writeValueAsString(d.defaultAny()));
            ps.setString(5, d.description());
            ps.setString(6, d.lifecycle().name());
            ps.setString(7, d.governance().name());
            ps.setBoolean(8, d.exposeToClient());
            if (d.reviewAfter() != null) {
              ps.setDate(9, Date.valueOf(LocalDate.parse(d.reviewAfter())));
            } else {
              ps.setNull(9, Types.DATE);
            }
            ps.setString(10, d.key());
            ps.setTimestamp(11, Timestamp.from(now));
            ps.executeUpdate();
          }
        }
        if (keys.isEmpty()) {
          try (PreparedStatement ps =
              conn.prepareStatement("UPDATE fw_feature_flags SET in_code = FALSE, updated_at = ? WHERE in_code = TRUE")) {
            ps.setTimestamp(1, Timestamp.from(now));
            ps.executeUpdate();
          }
        } else {
          Array arr = conn.createArrayOf("text", keys.toArray());
          try (PreparedStatement ps =
              conn.prepareStatement(
                  "UPDATE fw_feature_flags SET in_code = FALSE, updated_at = ? WHERE in_code = TRUE AND NOT (flag_key = ANY(?))")) {
            ps.setTimestamp(1, Timestamp.from(now));
            ps.setArray(2, arr);
            ps.executeUpdate();
          }
        }
        bumpAndNotify(conn, now);
        conn.commit();
      } catch (RuntimeException | SQLException e) {
        conn.rollback();
        throw e;
      }
    } catch (SQLException e) {
      throw FlagException.unavailable("flagsdb: syncDefinitions failed", e);
    }
  }

  @Override
  public List<ManagedFlag> listFlags() {
    try (Connection conn = dataSource.getConnection()) {
      return listFlags(conn);
    } catch (SQLException e) {
      throw FlagException.unavailable("flagsdb: listFlags failed", e);
    }
  }

  @Override
  public ManagedFlag getFlag(String key) {
    try (Connection conn = dataSource.getConnection()) {
      return getFlag(conn, key);
    } catch (SQLException e) {
      throw FlagException.unavailable("flagsdb: getFlag failed", e);
    }
  }

  @Override
  public ManagedFlag updateFlag(Context context, String key, UpdateFlagInput in) {
    Instant now = clock.instant();
    try (Connection conn = dataSource.getConnection()) {
      conn.setAutoCommit(false);
      try {
        ManagedFlag mf = getFlagForUpdate(conn, key);
        if (in.setDefault() && !mf.definition().validateValue(in.defaultValue())) {
          throw FlagException.validation("invalid default value for '" + key + "'");
        }
        if (in.setRules()) {
          for (Rule r : in.rules()) {
            r.validate(mf.definition());
          }
        }
        boolean killed = in.killed() != null ? in.killed() : mf.state().killed();
        @Nullable Object defVal = in.clearDefault() ? null : (in.setDefault() ? in.defaultValue() : mf.state().defaultValue());
        List<Rule> rules = in.setRules() ? in.rules() : mf.state().rules();
        try (PreparedStatement ps =
            conn.prepareStatement(
                "UPDATE fw_feature_flags SET killed = ?, default_override = ?::jsonb, rules = ?::jsonb, version = version + 1, updated_at = ? WHERE flag_key = ?")) {
          ps.setBoolean(1, killed);
          if (defVal == null) {
            ps.setNull(2, Types.VARCHAR);
          } else {
            ps.setString(2, MAPPER.writeValueAsString(defVal));
          }
          ps.setString(3, encodeRules(rules));
          ps.setTimestamp(4, Timestamp.from(now));
          ps.setString(5, key);
          ps.executeUpdate();
        }
        Map<String, Object> asked = new LinkedHashMap<>();
        if (in.killed() != null) {
          asked.put("killed", killed);
        }
        if (in.clearDefault() || in.setDefault()) {
          asked.put("defaultOverride", orNull(defVal));
        }
        if (in.setRules()) {
          asked.put("rules", MAPPER.readTree(encodeRules(rules)));
        }
        audit(conn, context, key, "UpdateFeatureFlag", asked.isEmpty() ? null : asked);
        bumpAndNotify(conn, now);
        conn.commit();
        return getFlag(conn, key);
      } catch (RuntimeException | SQLException e) {
        conn.rollback();
        throw e;
      }
    } catch (SQLException e) {
      throw FlagException.unavailable("flagsdb: updateFlag failed", e);
    }
  }

  @Override
  public ManagedFlag setClientOverride(Context context, String key, String clientId, ClientOverrideInput in) {
    if (clientId.isBlank()) {
      throw FlagException.validation("clientId is required");
    }
    Instant now = clock.instant();
    try (Connection conn = dataSource.getConnection()) {
      conn.setAutoCommit(false);
      try {
        ManagedFlag mf = getFlagForUpdate(conn, key);
        if (in.setValue() && !mf.definition().validateValue(in.value())) {
          throw FlagException.validation("invalid override value for '" + key + "'");
        }
        if (in.setSubRules()) {
          for (Rule r : in.subRules()) {
            r.validate(mf.definition());
          }
        }
        ClientOverride prev = loadOverride(conn, key, clientId);
        if (in.asClient()) {
          FlagManager.requireClientMayChange(mf.definition(), prev);
        }
        @Nullable Object val = in.clearValue() ? null : (in.setValue() ? in.value() : (prev == null ? null : prev.value()));
        List<Rule> subRules = in.setSubRules() ? in.subRules() : (prev == null ? List.of() : prev.subRules());
        boolean locked = in.locked() != null ? in.locked() : (prev != null && prev.locked());

        String sql =
            """
            INSERT INTO fw_feature_flag_overrides (flag_key, client_id, value, sub_rules, locked, version, updated_at)
            VALUES (?, ?, ?::jsonb, ?::jsonb, ?, 1, ?)
            ON CONFLICT (flag_key, client_id) DO UPDATE SET
                value      = EXCLUDED.value,
                sub_rules  = EXCLUDED.sub_rules,
                locked     = EXCLUDED.locked,
                version    = fw_feature_flag_overrides.version + 1,
                updated_at = EXCLUDED.updated_at
            """;
        try (PreparedStatement ps = conn.prepareStatement(sql)) {
          ps.setString(1, key);
          ps.setString(2, clientId);
          if (val == null) {
            ps.setNull(3, Types.VARCHAR);
          } else {
            ps.setString(3, MAPPER.writeValueAsString(val));
          }
          ps.setString(4, encodeRules(subRules));
          ps.setBoolean(5, locked);
          ps.setTimestamp(6, Timestamp.from(now));
          ps.executeUpdate();
        }
        Map<String, Object> asked = new LinkedHashMap<>();
        asked.put("clientId", clientId);
        if (in.clearValue() || in.setValue()) {
          asked.put("value", orNull(val));
        }
        if (in.setSubRules()) {
          asked.put("subRules", MAPPER.readTree(encodeRules(subRules)));
        }
        if (in.locked() != null) {
          asked.put("locked", locked);
        }
        audit(conn, context, key, "SetFeatureFlagClientOverride", asked);
        bumpAndNotify(conn, now);
        conn.commit();
        return getFlag(conn, key);
      } catch (RuntimeException | SQLException e) {
        conn.rollback();
        throw e;
      }
    } catch (SQLException e) {
      throw FlagException.unavailable("flagsdb: setClientOverride failed", e);
    }
  }

  @Override
  public ManagedFlag deleteClientOverride(Context context, String key, String clientId, boolean asClient) {
    Instant now = clock.instant();
    try (Connection conn = dataSource.getConnection()) {
      conn.setAutoCommit(false);
      try {
        ManagedFlag mf = getFlagForUpdate(conn, key);
        if (asClient) {
          FlagManager.requireClientMayChange(mf.definition(), loadOverride(conn, key, clientId));
        }
        try (PreparedStatement ps =
            conn.prepareStatement("DELETE FROM fw_feature_flag_overrides WHERE flag_key = ? AND client_id = ?")) {
          ps.setString(1, key);
          ps.setString(2, clientId);
          ps.executeUpdate();
        }
        audit(conn, context, key, "DeleteFeatureFlagClientOverride", Map.of("clientId", clientId));
        bumpAndNotify(conn, now);
        conn.commit();
        return getFlag(conn, key);
      } catch (RuntimeException | SQLException e) {
        conn.rollback();
        throw e;
      }
    } catch (SQLException e) {
      throw FlagException.unavailable("flagsdb: deleteClientOverride failed", e);
    }
  }

  @Override
  public void deleteOrphan(Context context, String key) {
    Instant now = clock.instant();
    try (Connection conn = dataSource.getConnection()) {
      conn.setAutoCommit(false);
      try {
        ManagedFlag mf = getFlagForUpdate(conn, key);
        if (mf.inCode()) {
          throw FlagException.validation("cannot delete flag '" + key + "' still declared in code");
        }
        try (PreparedStatement ps = conn.prepareStatement("DELETE FROM fw_feature_flags WHERE flag_key = ?")) {
          ps.setString(1, key);
          ps.executeUpdate();
        }
        audit(conn, context, key, "DeleteFeatureFlag", null);
        bumpAndNotify(conn, now);
        conn.commit();
      } catch (RuntimeException | SQLException e) {
        conn.rollback();
        throw e;
      }
    } catch (SQLException e) {
      throw FlagException.unavailable("flagsdb: deleteOrphan failed", e);
    }
  }

  private static void bumpAndNotify(Connection conn, Instant now) throws SQLException {
    long rev;
    String bumpSql =
        """
        INSERT INTO fw_feature_flag_revisions (singleton, revision, updated_at)
        VALUES (1, 1, ?)
        ON CONFLICT (singleton) DO UPDATE SET
            revision   = fw_feature_flag_revisions.revision + 1,
            updated_at = EXCLUDED.updated_at
        RETURNING revision
        """;
    try (PreparedStatement ps = conn.prepareStatement(bumpSql)) {
      ps.setTimestamp(1, Timestamp.from(now));
      try (ResultSet rs = ps.executeQuery()) {
        rs.next();
        rev = rs.getLong(1);
      }
    }
    try (PreparedStatement ps = conn.prepareStatement("SELECT pg_notify(?, ?)")) {
      ps.setString(1, NOTIFY_CHANNEL);
      ps.setString(2, Long.toString(rev));
      ps.execute();
    }
  }

  private static List<ManagedFlag> listFlags(Connection conn) throws SQLException {
    Map<String, ManagedFlag> byKey = new LinkedHashMap<>();
    Map<String, Map<String, ClientOverride>> overridesByKey = new LinkedHashMap<>();
    String sql =
        """
        SELECT flag_key, value_type, allowed_values, code_default, description,
               lifecycle, governance, expose_to_client, review_after, in_code,
               killed, default_override, rules, salt, version, updated_at
          FROM fw_feature_flags
         ORDER BY flag_key
        """;
    try (PreparedStatement ps = conn.prepareStatement(sql);
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        ManagedFlag mf = readFlagRow(rs, Map.of());
        byKey.put(mf.definition().key(), mf);
        overridesByKey.put(mf.definition().key(), new LinkedHashMap<>());
      }
    }
    if (byKey.isEmpty()) {
      return List.of();
    }
    try (PreparedStatement ps =
            conn.prepareStatement(
                "SELECT flag_key, client_id, value, sub_rules, locked FROM fw_feature_flag_overrides ORDER BY flag_key, client_id");
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        String fk = rs.getString(1);
        Map<String, ClientOverride> target = overridesByKey.get(fk);
        if (target != null) {
          target.put(rs.getString(2), decodeOverride(rs.getString(3), rs.getString(4), rs.getBoolean(5)));
        }
      }
    }
    List<ManagedFlag> out = new ArrayList<>(byKey.size());
    for (Map.Entry<String, ManagedFlag> e : byKey.entrySet()) {
      ManagedFlag mf = e.getValue();
      Map<String, ClientOverride> ov = overridesByKey.getOrDefault(e.getKey(), Map.of());
      FlagState st =
          new FlagState(
              mf.state().key(),
              mf.state().valueType(),
              mf.state().killed(),
              mf.state().defaultValue(),
              mf.state().salt(),
              mf.state().rules(),
              ov);
      out.add(new ManagedFlag(mf.definition(), mf.inCode(), st, mf.version(), mf.updatedAt()));
    }
    return out;
  }

  private static ManagedFlag getFlag(Connection conn, String key) throws SQLException {
    String sql =
        """
        SELECT flag_key, value_type, allowed_values, code_default, description,
               lifecycle, governance, expose_to_client, review_after, in_code,
               killed, default_override, rules, salt, version, updated_at
          FROM fw_feature_flags
         WHERE flag_key = ?
        """;
    try (PreparedStatement ps = conn.prepareStatement(sql)) {
      ps.setString(1, key);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          throw FlagException.notFound(key);
        }
        Map<String, ClientOverride> overrides = new LinkedHashMap<>();
        try (PreparedStatement ovPs =
            conn.prepareStatement(
                "SELECT client_id, value, sub_rules, locked FROM fw_feature_flag_overrides WHERE flag_key = ? ORDER BY client_id")) {
          ovPs.setString(1, key);
          try (ResultSet ovRs = ovPs.executeQuery()) {
            while (ovRs.next()) {
              overrides.put(ovRs.getString(1), decodeOverride(ovRs.getString(2), ovRs.getString(3), ovRs.getBoolean(4)));
            }
          }
        }
        return readFlagRow(rs, overrides);
      }
    }
  }

  private static ManagedFlag getFlagForUpdate(Connection conn, String key) throws SQLException {
    String sql =
        """
        SELECT flag_key, value_type, allowed_values, code_default, description,
               lifecycle, governance, expose_to_client, review_after, in_code,
               killed, default_override, rules, salt, version, updated_at
          FROM fw_feature_flags
         WHERE flag_key = ?
           FOR UPDATE
        """;
    try (PreparedStatement ps = conn.prepareStatement(sql)) {
      ps.setString(1, key);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          throw FlagException.notFound(key);
        }
        return readFlagRow(rs, Map.of());
      }
    }
  }

  private static @Nullable ClientOverride loadOverride(Connection conn, String key, String clientId) throws SQLException {
    try (PreparedStatement ps =
        conn.prepareStatement("SELECT value, sub_rules, locked FROM fw_feature_flag_overrides WHERE flag_key = ? AND client_id = ?")) {
      ps.setString(1, key);
      ps.setString(2, clientId);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          return null;
        }
        return decodeOverride(rs.getString(1), rs.getString(2), rs.getBoolean(3));
      }
    }
  }

  private static ManagedFlag readFlagRow(ResultSet rs, Map<String, ClientOverride> overrides) throws SQLException {
    String key = rs.getString(1);
    ValueType vt = ValueType.valueOf(rs.getString(2));
    List<String> allowed = decodeStringList(rs.getString(3));
    @Nullable Object codeDef = decodeScalar(rs.getString(4));
    String desc = rs.getString(5);
    Lifecycle lc = Lifecycle.valueOf(rs.getString(6));
    Governance gov = Governance.valueOf(rs.getString(7));
    boolean expose = rs.getBoolean(8);
    Date reviewDate = rs.getDate(9);
    @Nullable String reviewAfter = reviewDate == null ? null : reviewDate.toLocalDate().toString();
    boolean inCode = rs.getBoolean(10);
    boolean killed = rs.getBoolean(11);
    @Nullable Object defOv = decodeScalar(rs.getString(12));
    List<Rule> rules = decodeRules(rs.getString(13));
    String salt = rs.getString(14);
    long version = rs.getLong(15);
    Instant updatedAt = rs.getTimestamp(16).toInstant();

    boolean defBool = vt == ValueType.BOOL && Boolean.TRUE.equals(codeDef);
    String defEnum = vt == ValueType.ENUM && codeDef instanceof String s ? s : "";
    FlagDefinition def = new FlagDefinition(key, vt, allowed, defBool, defEnum, desc, lc, gov, expose, reviewAfter);
    FlagState st = new FlagState(key, vt, killed, defOv, salt, rules, overrides);
    return new ManagedFlag(def, inCode, st, version, updatedAt);
  }

  private static ClientOverride decodeOverride(@Nullable String valJson, @Nullable String subJson, boolean locked) {
    return new ClientOverride(null, locked, decodeScalar(valJson), decodeRules(subJson));
  }

  static List<String> decodeStringList(@Nullable String json) {
    if (json == null || json.isBlank()) {
      return List.of();
    }
    JsonNode n = MAPPER.readTree(json);
    if (!n.isArray()) {
      return List.of();
    }
    List<String> out = new ArrayList<>();
    for (JsonNode e : n) {
      out.add(e.asString());
    }
    return out;
  }

  static @Nullable Object decodeScalar(@Nullable String json) {
    if (json == null || json.isBlank()) {
      return null;
    }
    JsonNode n = MAPPER.readTree(json);
    if (n.isNull()) {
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

  static String encodeRules(List<Rule> rules) {
    List<Map<String, Object>> wire = new ArrayList<>(rules.size());
    for (Rule r : rules) {
      Map<String, Object> m = new LinkedHashMap<>();
      m.put("id", r.id());
      List<Map<String, Object>> cs = new ArrayList<>(r.clauses().size());
      for (Clause c : r.clauses()) {
        Map<String, Object> cm = new LinkedHashMap<>();
        cm.put("attribute", c.attribute());
        cm.put("op", c.op().wire());
        cm.put("values", c.values());
        cs.add(cm);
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
      wire.add(m);
    }
    return MAPPER.writeValueAsString(wire);
  }

  static List<Rule> decodeRules(@Nullable String json) {
    if (json == null || json.isBlank()) {
      return List.of();
    }
    JsonNode arr = MAPPER.readTree(json);
    if (!arr.isArray()) {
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
      Object val = decodeScalarNode(r.get("value"));
      if (val != null) {
        out.add(new Rule(r.get("id").asString(), clauses, ro, val));
      }
    }
    return out;
  }

  private static @Nullable Object decodeScalarNode(@Nullable JsonNode n) {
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
