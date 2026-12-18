package io.logres.seroni.usecase;

import io.logres.seroni.conformance.Conformance;
import io.logres.seroni.conformance.JsonVectors;
import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.core.Ids;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.database.Migrations;
import io.logres.seroni.database.PostgresFixture;
import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.net.URI;
import java.sql.Connection;
import java.sql.ResultSet;
import java.sql.Statement;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Writes and checks {@code conformance/outbox/outbox.json} (the rows the outbox writer stores) and
 * {@code conformance/migrations/outbox.json} (the history of the outbox migration set), which the
 * Rust implementation reads, and {@code conformance/outbox/outbox-timers.json} (scheduled and
 * bounded dispatch jobs, section 7a amendment 2026-12-03), which Go reads and Rust does not yet.
 * {@code conformance/outbox/outbox-push.json} (the {@code PUSH} rows, push contract section 18) is
 * written by Go and only compared here, with its {@code invalidPushes}.
 */
class OutboxConformanceTest {

  private static final String FILE = "outbox/outbox.json";
  private static final String TIMERS_FILE = "outbox/outbox-timers.json";
  private static final String PUSH_FILE = "outbox/outbox-push.json";
  private final ObjectMapper json = Json.newMapper();

  record Line(String sku, int quantity) {}

  record Placed(
      EventMetadata metadata,
      String orderId,
      String customer,
      List<Line> lines,
      long totalCents,
      @Nullable String note,
      Instant placedAt)
      implements DomainEvent {}

  record Cancelled(EventMetadata metadata, String orderId, String reason) implements DomainEvent {}

  record Subject(String value) implements AggregateId {}

  @Test
  void insertStatementIsTheSharedFile() {
    Conformance.check("sql/outbox/insert.sql", OutboxWriter.INSERT_SQL);
  }

  @Test
  void outboxVectors() throws Exception {
    vectors(FILE, true, false);
  }

  @Test
  void timerVectors() throws Exception {
    vectors(TIMERS_FILE, false, false);
  }

  /**
   * Writes outbox.json and outbox-timers.json again with every job whose payload is JSON made
   * through a declared job type ({@link JobType#builder}; write-path contract section 7b): the rows
   * are the vector's, byte for byte, so a job type writes the row the string builder writes.
   */
  @Test
  void outboxVectorsThroughJobTypes() throws Exception {
    vectors(FILE, false, true);
    vectors(TIMERS_FILE, false, true);
  }

  /** The payload of every vector job whose payload is JSON: the members the vectors use. */
  record VectorJobData(
      @Nullable String invoiceId, @Nullable List<Integer> amounts, @Nullable String orderId) {}

  @Test
  void pushVectors() throws Exception {
    ObjectNode doc = JsonVectors.read(PUSH_FILE);
    try (PostgresFixture pg = PostgresFixture.start()) {
      HikariConfig config = new HikariConfig();
      config.setJdbcUrl(pg.jdbcUrl());
      config.setUsername(pg.username());
      config.setPassword(pg.password());
      try (HikariDataSource ds = new HikariDataSource(config)) {
        Migrations.apply(
            "main",
            ds,
            List.of(new MigrationSet("outbox", OutboxConformanceTest.class.getClassLoader(), "db/migration/outbox")));
        for (JsonNode c : doc.get("cases")) {
          ObjectNode row = (ObjectNode) c;
          row.set("rows", write(ds, row, false));
        }
      }
    }
    for (JsonNode c : doc.get("invalidPushes")) {
      Throwable refused =
          org.assertj.core.api.Assertions.catchThrowable(
              () -> {
                Push push = invalidPush(c);
                push.checkFits(Push.DEFAULT_MAX_DATA_BYTES);
              });
      org.assertj.core.api.Assertions.assertThat(refused).as(c.toString()).isInstanceOf(InvalidPushException.class);
      org.assertj.core.api.Assertions.assertThat(((InvalidPushException) refused).reason()).as(c.toString()).isEqualTo(c.get("code").asString());
    }
    JsonVectors.check(PUSH_FILE, doc);
  }

  /** A push as an {@code invalidPushes} case builds it: data as JSON text, or padded to a size. */
  private static Push invalidPush(JsonNode c) {
    String data;
    if (c.has("dataText")) {
      data = c.get("dataText").asString();
    } else if (c.has("padBytes")) {
      data = "{\"p\":\"" + "x".repeat(c.get("padBytes").asInt()) + "\"}";
    } else {
      data = JsonVectors.mapper().writeValueAsString(c.get("data"));
    }
    Push push = new Push(c.get("topic").asString(), c.get("type").asString(), data);
    if (c.has("id")) {
      push = push.withId(c.get("id").asString());
    }
    if (c.has("clientCode")) {
      push = push.withClientCode(c.get("clientCode").asString());
    }
    return push;
  }

  private void vectors(String file, boolean checkHistory, boolean viaJobTypes) throws Exception {
    ObjectNode doc = JsonVectors.read(file);
    try (PostgresFixture pg = PostgresFixture.start()) {
      HikariConfig config = new HikariConfig();
      config.setJdbcUrl(pg.jdbcUrl());
      config.setUsername(pg.username());
      config.setPassword(pg.password());
      try (HikariDataSource ds = new HikariDataSource(config)) {
        Migrations.apply(
            "main",
            ds,
            List.of(new MigrationSet("outbox", OutboxConformanceTest.class.getClassLoader(), "db/migration/outbox")));
        if (checkHistory) {
          io.logres.seroni.conformance.Conformance.check(
              "migrations/outbox.json", history(ds, "outbox"));
        }

        for (JsonNode c : doc.get("cases")) {
          ObjectNode row = (ObjectNode) c;
          row.set("rows", write(ds, row, viaJobTypes));
        }
      }
    }
    for (JsonNode c : doc.get("invalidDispatchJobs")) {
      ObjectNode row = (ObjectNode) c;
      row.remove("error");
      try {
        dispatchJob(row, false);
        row.putNull("error");
      } catch (IllegalArgumentException e) {
        row.put("error", e.getMessage());
      }
    }
    JsonVectors.check(file, doc);
  }

  private ArrayNode write(HikariDataSource ds, ObjectNode c, boolean viaJobTypes) throws Exception {
    Instant now = Instant.parse(c.get("now").asString());
    JsonNode ctx = c.get("context");
    Context context =
        new Context(
            new ClientId(ctx.get("client").asString()),
            ctx.has("principal") ? new PrincipalId(ctx.get("principal").asString()) : null,
            ctx.has("application") ? new ApplicationCode(ctx.get("application").asString()) : null,
            new CorrelationId(ctx.get("correlation").asString()),
            ctx.has("causation") ? ctx.get("causation").asString() : null,
            ctx.has("execution") ? ctx.get("execution").asString() : null);
    List<DomainEvent> events = new ArrayList<>();
    for (JsonNode e : c.get("events")) {
      events.add(event(context, now, e));
    }
    List<DispatchJob> jobs = new ArrayList<>();
    for (JsonNode j : c.get("dispatchJobs")) {
      jobs.add(dispatchJob(j, viaJobTypes));
    }
    List<Push> pushes = new ArrayList<>();
    if (c.has("pushes")) {
      for (JsonNode p : c.get("pushes")) {
        Push push = Push.ofJson(p.get("topic").asString(), p.get("type").asString(), JsonVectors.mapper().writeValueAsString(p.get("data")));
        if (p.has("id")) {
          push = push.withId(p.get("id").asString());
        }
        if (p.has("clientCode")) {
          push = push.withClientCode(p.get("clientCode").asString());
        }
        if (p.has("messageGroup")) {
          push = push.withMessageGroup(p.get("messageGroup").asString());
        }
        if (p.path("ungrouped").asBoolean(false)) {
          push = push.withoutMessageGroup();
        }
        pushes.add(push);
      }
    }
    JsonNode a = c.get("audit");
    Map<String, Object> data = null;
    if (a.has("data")) {
      data = new LinkedHashMap<>();
      for (Map.Entry<String, JsonNode> d : a.get("data").properties()) {
        data.put(d.getKey(), d.getValue().isNumber() ? d.getValue().numberValue() : d.getValue().asString());
      }
    }
    AuditEntry audit =
        new AuditEntry(
            a.get("entityType").asString(),
            a.get("entityId").asString(),
            a.get("operation").asString(),
            data,
            context.principal() == null ? null : context.principal().value(),
            now,
            a.get("source").asString(),
            context.correlationId().value(),
            context.application() == null ? null : context.application().value(),
            context.client());

    OutboxWriter writer = new OutboxWriter(new Ids(() -> now), () -> now);
    try (Connection conn = ds.getConnection()) {
      try (Statement s = conn.createStatement()) {
        s.execute("TRUNCATE outbox_messages");
      }
      conn.setAutoCommit(false);
      Tx tx = new Tx(conn);
      writer.writeEvents(tx, context, events);
      if (!jobs.isEmpty()) {
        writer.writeDispatchJobs(tx, context, jobs);
      }
      if (!pushes.isEmpty()) {
        writer.writePushes(tx, context, pushes);
      }
      writer.writeAudit(tx, audit);
      conn.commit();
      conn.setAutoCommit(true);
      return rows(conn);
    }
  }

  private DomainEvent event(Context context, Instant now, JsonNode e) {
    String[] t = e.get("type").asString().split(":");
    EventType type = new EventType(t[0], t[1], t[2], t[3]);
    Subject subject = new Subject(e.get("subjectId").asString());
    EventMetadata meta =
        new EventMetadata(
            e.get("eventId").asString(),
            "1.0",
            type.type(),
            type.source(),
            type.subject(subject),
            now,
            context.correlationId().value(),
            context.principal() == null ? null : context.principal().value(),
            context.causationId(),
            context.executionId(),
            type.messageGroup(subject));
    if (e.has("messageGroup")) {
      meta = meta.withMessageGroup(e.get("messageGroup").asString());
    }
    JsonNode f = e.get("fields");
    return switch (e.get("kind").asString()) {
      case "placed" -> {
        List<Line> lines = new ArrayList<>();
        for (JsonNode l : f.get("lines")) {
          lines.add(new Line(l.get("sku").asString(), l.get("quantity").asInt()));
        }
        yield new Placed(
            meta,
            f.get("orderId").asString(),
            f.get("customer").asString(),
            lines,
            f.get("totalCents").asLong(),
            f.get("note").isNull() ? null : f.get("note").asString(),
            Instant.parse(f.get("placedAt").asString()));
      }
      case "cancelled" -> new Cancelled(meta, f.get("orderId").asString(), f.get("reason").asString());
      default -> throw new IllegalArgumentException("unknown event kind " + e);
    };
  }

  private DispatchJob dispatchJob(JsonNode j, boolean viaJobTypes) {
    String code = j.get("code").asString();
    URI target = URI.create(j.get("targetUrl").asString());
    DispatchJob.Builder b;
    if (viaJobTypes && !j.has("payloadText")) {
      VectorJobData data =
          j.has("jsonPayload")
              ? json.treeToValue(j.get("jsonPayload"), VectorJobData.class)
              : new VectorJobData(null, null, null);
      b = JobType.of(code, VectorJobData.class).builder(target, data);
    } else {
      b = DispatchJob.builder(code, target);
    }
    if (j.has("id")) b.id(j.get("id").asString());
    if (j.has("kind")) b.kind(DispatchJob.Kind.valueOf(j.get("kind").asString()));
    if (j.has("source")) b.source(j.get("source").asString());
    if (j.has("subject")) b.subject(j.get("subject").asString());
    if (!viaJobTypes && j.has("jsonPayload")) b.jsonPayload(j.get("jsonPayload"));
    if (j.has("payloadText")) b.payload(j.get("payloadText").asString(), j.get("contentType").asString());
    if (j.has("dataOnly")) b.dataOnly(j.get("dataOnly").asBoolean());
    if (j.has("externalId")) b.externalId(j.get("externalId").asString());
    if (j.has("eventId")) b.eventId(j.get("eventId").asString());
    if (j.has("platformClientId")) b.platformClientId(j.get("platformClientId").asString());
    if (j.has("subscriptionId")) b.subscriptionId(j.get("subscriptionId").asString());
    if (j.has("serviceAccountId")) b.serviceAccountId(j.get("serviceAccountId").asString());
    if (j.has("dispatchPoolId")) b.dispatchPoolId(j.get("dispatchPoolId").asString());
    if (j.has("messageGroup")) b.messageGroup(j.get("messageGroup").asString());
    if (j.has("mode")) b.mode(DispatchJob.Mode.valueOf(j.get("mode").asString()));
    if (j.has("sequence")) b.sequence(j.get("sequence").asInt());
    if (j.has("timeoutSeconds")) b.timeoutSeconds(j.get("timeoutSeconds").asInt());
    if (j.has("maxRetries")) b.maxRetries(j.get("maxRetries").asInt());
    if (j.has("metadata")) {
      for (JsonNode pair : j.get("metadata")) {
        b.metadata(pair.get(0).asString(), pair.get(1).asString());
      }
    }
    if (j.has("queue")) b.queue(DispatchJob.Queue.valueOf(j.get("queue").asString()));
    if (j.has("descriptor")) b.descriptor(j.get("descriptor").asString());
    if (j.has("connectionId")) b.connectionId(j.get("connectionId").asString());
    if (j.has("idempotencyKey")) b.idempotencyKey(j.get("idempotencyKey").asString());
    if (j.has("scheduledFor")) b.scheduledFor(Instant.parse(j.get("scheduledFor").asString()));
    if (j.has("expiresAt")) b.expiresAt(Instant.parse(j.get("expiresAt").asString()));
    return b.build();
  }

  private ArrayNode rows(Connection conn) throws Exception {
    ArrayNode out = json.createArrayNode();
    try (Statement s = conn.createStatement();
        ResultSet rs =
            s.executeQuery(
                "SELECT id, type, message_group, status, retry_count, client_id, payload_size, headers::text,"
                    + " error_message, " + utc("created_at") + ", " + utc("updated_at") + ", payload"
                    + " FROM outbox_messages ORDER BY ctid")) {
      while (rs.next()) {
        ObjectNode r = out.addObject();
        String type = rs.getString(2);
        r.put("id", type.equals("AUDIT_LOG") ? "<tsid>" : rs.getString(1));
        r.put("type", type);
        r.put("message_group", rs.getString(3));
        r.put("status", rs.getInt(4));
        r.put("retry_count", rs.getInt(5));
        r.put("client_id", rs.getString(6));
        r.put("payload_size", rs.getInt(7));
        r.put("headers", rs.getString(8));
        r.put("error_message", rs.getString(9));
        r.put("created_at", rs.getString(10));
        r.put("updated_at", rs.getString(11));
        String payload = rs.getString(12);
        ObjectNode parsed = (ObjectNode) json.readTree(payload);
        for (String nested : List.of("data", "operationData")) {
          if (parsed.has(nested) && parsed.get(nested).isString()) {
            parsed.set(nested, json.readTree(parsed.get(nested).asString()));
          }
        }
        r.set("payload", parsed);
        r.put("payloadText", payload);
      }
    }
    return out;
  }

  /** A timestamptz column as UTC text with microseconds, whatever the session's time zone. */
  static String utc(String column) {
    return "to_char(" + column + " AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')";
  }

  /** The history rows of one module as JSON, without applied_at. */
  static String history(HikariDataSource ds, String module) throws Exception {
    ObjectMapper m = Json.newMapper();
    ObjectNode doc = m.createObjectNode();
    doc.put(
        "description",
        "The fw_schema_history rows the Java migration runner writes for the set of module "
            + module
            + " (applied_at left out). A Rust run of the same set writes the same rows, and the Rust runner accepts a database holding them.");
    doc.put("module", module);
    ArrayNode rows = doc.putArray("rows");
    try (Connection c = ds.getConnection();
        Statement s = c.createStatement();
        ResultSet rs =
            s.executeQuery(
                "SELECT version, description, checksum FROM fw_schema_history WHERE module = '"
                    + module
                    + "' ORDER BY version")) {
      while (rs.next()) {
        ObjectNode r = rows.addObject();
        r.put("version", rs.getInt(1));
        r.put("description", rs.getString(2));
        r.put("checksum", rs.getString(3));
      }
    }
    return m.writerWithDefaultPrettyPrinter().writeValueAsString(doc) + "\n";
  }
}
