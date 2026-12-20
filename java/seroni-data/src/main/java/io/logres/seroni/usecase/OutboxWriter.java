package io.logres.seroni.usecase;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Ids;
import io.logres.seroni.database.MigrationSet;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.TraceHeaders;
import java.nio.charset.StandardCharsets;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.sql.Types;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Writes events and audit rows to the {@code outbox_messages} table, inside the attempt's
 * transaction (write-path contract, section 7). The table and the payloads are those of the
 * FlowCatalyst Java SDK, so the platform's outbox processor reads them unchanged.
 *
 * <ul>
 *   <li>An event row: type {@code EVENT}, row id = the event's id, the event's message group,
 *       status {@code 0}, the {@code client_id} of the context, and the SDK's event payload:
 *       {@code specVersion, type, source, subject, data} (the record's fields as a JSON string,
 *       without the metadata), {@code correlationId, causationId, deduplicationId} (the event
 *       id), {@code messageGroup}, {@code clientCode} (the context's client, unless it is {@link
 *       ClientId#PLATFORM}: a platform-scoped event names none) and {@code contextData} (the
 *       principal and the execution id, when present).
 *   <li>A dispatch-job row: type {@code DISPATCH_JOB}, row id = the job's id, the job's message
 *       group, and the platform's dispatch-jobs batch item as the payload (section 7a), which the
 *       platform's outbox processor sends unchanged. The context's client is the item's {@code
 *       clientCode}, unless the job names a {@code platformClientId} or the context's client is
 *       {@link ClientId#PLATFORM}.
 *   <li>A push row ({@link #writePushes}): type {@code PUSH}, the push's id, its message group (the
 *       topic by default), and the payload {@code topic, type, data, clientCode, pushId}, which the
 *       platform's push gateway delivers; the statement also wakes the outbox processor.
 *   <li>A module's item ({@link #writeItem}): type {@code USAGE} or {@code MAIL}, the item's id and
 *       payload, no message group.
 *   <li>The audit row: type {@code AUDIT_LOG}, no message group, the SDK's audit payload, whose
 *       {@code clientCode} is the entry's client unless that is {@link ClientId#PLATFORM}.
 * </ul>
 *
 * <p>A row written inside a trace carries the trace context of the span that writes it in the
 * {@code headers} column, as {@code {"traceparent": ..., "tracestate": ...}}; outside a trace the
 * column stays null (tracing contract, section 5).
 *
 * <p>Provided by {@link OutboxModule}.
 */
public final class OutboxWriter implements Sink {

  /** The module id; the migration history is keyed by it. */
  public static final String ID = "outbox";

  /**
   * The SDK's insert, so a row from here and a row from the SDK are the same shape. The text is the
   * shared file {@code conformance/sql/outbox/insert.sql}, which the Rust writer sends too
   * ({@code OutboxConformanceTest} checks it); it has no trailing newline.
   */
  static final String INSERT_SQL =
      """
      INSERT INTO outbox_messages (
        id, type, message_group, payload, status, created_at, updated_at,
        client_id, payload_size, headers
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""";

  /** The channel the platform's outbox processor listens on for {@code PUSH} rows. */
  static final String PUSH_NOTIFY_CHANNEL = "fc_outbox_push";

  /**
   * The {@code PUSH} row's insert: the shared insert's columns, and a notification on {@link
   * #PUSH_NOTIFY_CHANNEL} in the same statement, so the platform's outbox processor wakes when the
   * transaction commits and not before.
   */
  static final String INSERT_PUSH_SQL =
      """
      WITH woken AS (SELECT pg_notify('fc_outbox_push', ''))
      INSERT INTO outbox_messages (
        id, type, message_group, payload, status, created_at, updated_at,
        client_id, payload_size, headers
      )
      SELECT ?::text, ?::text, ?::text, ?::text, ?::smallint, ?::timestamptz, ?::timestamptz,
        ?::text, ?::integer, ?::jsonb
      FROM woken""";

  private static final String TYPE_EVENT = "EVENT";
  private static final String TYPE_PUSH = "PUSH";
  private static final String TYPE_AUDIT_LOG = "AUDIT_LOG";
  private static final String TYPE_DISPATCH_JOB = "DISPATCH_JOB";
  private static final int STATUS_PENDING = 0;

  private final ObjectMapper mapper = Json.newMapper();
  private final Ids ids;
  private final InstantSource clock;

  /** Declares the {@code outbox_messages} migration on an application for linear assembly. */
  public static void declare(App app) {
    MigrationSet.contribute(app.module(ID), OutboxWriter.class, "db/migration/outbox");
  }

  /** Creates an {@link OutboxWriter} using the boot ids and clock. */
  public static OutboxWriter create(Boot boot) {
    return new OutboxWriter(boot.ids(), boot.clock());
  }

  public OutboxWriter(Ids ids, InstantSource clock) {
    this.ids = ids;
    this.clock = clock;
  }

  @Override
  public void writeEvents(Tx tx, Context context, List<DomainEvent> events) throws SQLException {
    List<Row> rows = new ArrayList<>(events.size());
    for (DomainEvent event : events) {
      String payload = serialize(eventPayload(context, event));
      rows.add(
          new Row(
              event.metadata().eventId(),
              TYPE_EVENT,
              event.metadata().messageGroup(),
              payload,
              context.client().value()));
    }
    insert(tx, rows);
  }

  @Override
  public void writeDispatchJobs(Tx tx, Context context, List<DispatchJob> jobs)
      throws SQLException {
    List<Row> rows = new ArrayList<>(jobs.size());
    for (DispatchJob job : jobs) {
      String id = job.id() != null ? job.id() : ids.generate();
      rows.add(
          new Row(
              id,
              TYPE_DISPATCH_JOB,
              job.messageGroup(),
              serialize(dispatchJobPayload(context, id, job)),
              context.client().value()));
    }
    insert(tx, rows);
  }

  /**
   * Writes one {@code PUSH} row per push, in order, in {@code tx} (push contract section 18, the
   * row of {@code conformance/outbox/outbox-push.json}). The row's id is the push's id (generated
   * unless {@link Push#withId} gave one), its message group {@link Push#group()} (the topic unless
   * the push says otherwise), its {@code client_id} the context's client, and its payload, compact,
   * in the order {@code topic}, {@code type}, {@code data} (the object itself), {@code clientCode}
   * and {@code pushId}. {@code clientCode} is the push's own, else the context's client unless that
   * is {@link ClientId#PLATFORM} (a platform-scoped push names none), as for a dispatch job. The
   * statement also notifies {@code fc_outbox_push}, delivered when the transaction commits. The
   * caller checks the size against {@code push.max-data-bytes} ({@link Push#checkFits}).
   *
   * @param tx the caller's transaction
   * @param context who is acting, for which client
   * @param pushes the pushes
   * @throws SQLException on a database error
   */
  @Override
  public void writePushes(Tx tx, Context context, List<Push> pushes) throws SQLException {
    if (pushes.isEmpty()) {
      return;
    }
    Instant written = clock.instant();
    Timestamp now = Timestamp.from(written);
    String headers = traceHeaders(written);
    try (PreparedStatement statement = tx.connection().prepareStatement(INSERT_PUSH_SQL)) {
      for (Push push : pushes) {
        String id = push.id() != null ? push.id() : ids.generate();
        String code = push.clientCode();
        if (code == null && namesClient(context.client())) {
          code = context.client().value();
        }
        String payload = pushPayload(push, code, id);
        statement.setString(1, id);
        statement.setString(2, TYPE_PUSH);
        statement.setString(3, push.group());
        statement.setString(4, payload);
        statement.setInt(5, STATUS_PENDING);
        statement.setTimestamp(6, now);
        statement.setTimestamp(7, now);
        statement.setString(8, context.client().value());
        statement.setInt(9, payload.getBytes(StandardCharsets.UTF_8).length);
        if (headers == null) {
          statement.setNull(10, Types.OTHER);
        } else {
          statement.setObject(10, headers, Types.OTHER);
        }
        statement.addBatch();
      }
      statement.executeBatch();
    }
  }

  /**
   * The {@code PUSH} row's payload: {@code topic}, {@code type}, {@code data} (the compact JSON
   * object, written as it is), {@code clientCode} when the push names a client, {@code pushId}.
   */
  private String pushPayload(Push push, @Nullable String clientCode, String id) {
    StringBuilder out = new StringBuilder(push.data().length() + 128);
    out.append("{\"topic\":").append(mapper.writeValueAsString(push.topic()));
    out.append(",\"type\":").append(mapper.writeValueAsString(push.type()));
    out.append(",\"data\":").append(push.data());
    if (clientCode != null) {
      out.append(",\"clientCode\":").append(mapper.writeValueAsString(clientCode));
    }
    out.append(",\"pushId\":").append(mapper.writeValueAsString(id)).append('}');
    return out.toString();
  }

  /**
   * Writes a framework module's outbox item in {@code tx}, for {@code context}'s client: type the
   * item's, row id the item's, no message group, the payload unchanged, the trace context in {@code
   * headers} (write-path contract section 7, amendment 2026-12-04). The runner calls it for a plan's
   * {@link ModuleStep.Item}; a module that writes its row outside a use case (mail's {@code
   * Mails.send}) calls it in a transaction it owns. An item the runner would refuse is refused here
   * and nothing is written.
   *
   * @param tx the caller's transaction
   * @param context who is acting, for which client
   * @param item the item
   * @throws IllegalArgumentException when the item is malformed ({@link OutboxItem#problem})
   * @throws SQLException on a database error
   */
  @Override
  public void writeItem(Tx tx, Context context, OutboxItem item) throws SQLException {
    String problem = item.problem();
    if (problem != null) {
      throw new IllegalArgumentException(problem);
    }
    insert(tx, List.of(new Row(item.id(), item.type().name(), null, item.payload(), context.client().value())));
  }

  @Override
  public void writeAudit(Tx tx, AuditEntry entry) throws SQLException {
    String payload = serialize(auditPayload(entry));
    insert(tx, List.of(new Row(ids.generate(), TYPE_AUDIT_LOG, null, payload, entry.client().value())));
  }

  // ---- payloads (the SDK's CreateEventDto and CreateAuditLogDto shapes) ----------------------

  Map<String, Object> eventPayload(Context context, DomainEvent event) {
    EventMetadata meta = event.metadata();
    ObjectNode data = mapper.valueToTree(event);
    data.remove("metadata");

    Map<String, Object> payload = new LinkedHashMap<>();
    payload.put("specVersion", meta.specVersion());
    payload.put("type", meta.type());
    payload.put("source", meta.source());
    payload.put("subject", meta.subject());
    payload.put("data", mapper.writeValueAsString(data));
    payload.put("correlationId", meta.correlationId());
    if (meta.causationId() != null) {
      payload.put("causationId", meta.causationId());
    }
    payload.put("deduplicationId", meta.eventId());
    payload.put("messageGroup", meta.messageGroup());
    if (namesClient(context.client())) {
      payload.put("clientCode", context.client().value());
    }
    List<Map<String, String>> contextData = new ArrayList<>();
    if (meta.principalId() != null) {
      contextData.add(entry("principalId", meta.principalId()));
    }
    if (meta.operatorId() != null) {
      contextData.add(entry("operatorId", meta.operatorId()));
      contextData.add(entry("operatorType", meta.operatorType() == null ? "" : meta.operatorType()));
    }
    if (meta.executionId() != null) {
      contextData.add(entry("executionId", meta.executionId()));
    }
    if (!contextData.isEmpty()) {
      payload.put("contextData", contextData);
    }
    return payload;
  }

  /**
   * The platform's dispatch-jobs batch item (Go {@code BatchItem}), with only the fields it reads;
   * {@code metadata} is its array of key/value pairs, never an object.
   */
  Map<String, Object> dispatchJobPayload(Context context, String id, DispatchJob job) {
    Map<String, Object> payload = new LinkedHashMap<>();
    payload.put("id", id);
    payload.put("kind", job.kind().name());
    payload.put("code", job.code());
    payload.put("source", job.source());
    putIfSet(payload, "subject", job.subject());
    payload.put("targetUrl", job.targetUrl().toString());
    payload.put("payload", job.payload());
    payload.put("payloadContentType", job.payloadContentType());
    payload.put("dataOnly", job.dataOnly());
    putIfSet(payload, "externalId", job.externalId());
    putIfSet(payload, "eventId", job.eventId());
    payload.put("correlationId", context.correlationId().value());
    putIfSet(payload, "clientId", job.platformClientId());
    if (job.platformClientId() == null && namesClient(context.client())) {
      // the platform resolves the code to its client; an explicit platformClientId wins
      payload.put("clientCode", context.client().value());
    }
    putIfSet(payload, "subscriptionId", job.subscriptionId());
    putIfSet(payload, "serviceAccountId", job.serviceAccountId());
    putIfSet(payload, "dispatchPoolId", job.dispatchPoolId());
    putIfSet(payload, "messageGroup", job.messageGroup());
    if (job.mode() != null) {
      payload.put("mode", job.mode().name());
    }
    putIfSet(payload, "sequence", job.sequence());
    putIfSet(payload, "timeoutSeconds", job.timeoutSeconds());
    putIfSet(payload, "maxRetries", job.maxRetries());
    if (!job.metadata().isEmpty()) {
      List<Map<String, String>> metadata = new ArrayList<>(job.metadata().size());
      job.metadata().forEach((k, v) -> metadata.add(entry(k, v)));
      payload.put("metadata", metadata);
    }
    if (job.queue() != null) {
      payload.put("queue", job.queue().name());
    }
    putIfSet(payload, "descriptor", job.descriptor());
    putIfSet(payload, "connectionId", job.connectionId());
    putIfSet(payload, "idempotencyKey", job.idempotencyKey());
    // Instant.toString: UTC, Z, a fraction of 0, 3, 6 or 9 digits, which the platform reads as RFC 3339
    if (job.scheduledFor() != null) {
      payload.put("scheduledFor", job.scheduledFor().toString());
    }
    if (job.expiresAt() != null) {
      payload.put("expiresAt", job.expiresAt().toString());
    }
    putIfSet(payload, "dispatchPoolCode", job.dispatchPoolCode());
    putIfSet(payload, "connectionCode", job.connectionCode());
    return payload;
  }

  private static void putIfSet(Map<String, Object> payload, String key, @Nullable Object value) {
    if (value != null) {
      payload.put(key, value);
    }
  }

  Map<String, Object> auditPayload(AuditEntry entry) {
    Map<String, Object> payload = new LinkedHashMap<>();
    payload.put("entityType", entry.entityType());
    payload.put("entityId", entry.entityId());
    payload.put("operation", entry.operation());
    if (entry.data() != null || entry.operatorId() != null) {
      // the audit DTO has no operator field: it rides in operationData, after the command's data
      Map<String, Object> operation = new LinkedHashMap<>();
      if (entry.data() != null) {
        operation.putAll(entry.data());
      }
      if (entry.operatorId() != null) {
        operation.put("operatorId", entry.operatorId());
        operation.put("operatorType", entry.operatorType() == null ? "" : entry.operatorType());
      }
      payload.put("operationData", mapper.writeValueAsString(operation));
    }
    if (entry.principalId() != null) {
      payload.put("principalId", entry.principalId());
    }
    payload.put("performedAt", entry.performedAt().toString());
    payload.put("source", entry.source());
    payload.put("correlationId", entry.correlationId());
    if (entry.applicationCode() != null) {
      payload.put("applicationCode", entry.applicationCode());
    }
    if (namesClient(entry.client())) {
      payload.put("clientCode", entry.client().value());
    }
    return payload;
  }

  /**
   * Whether a payload names the client as its {@code clientCode}: every client but {@link
   * ClientId#PLATFORM} ("no particular client"), which is no platform client's identifier, so the
   * platform could not resolve it (write-path contract section 7, amended 2026-11-18). The row's
   * {@code client_id} column keeps the client either way.
   */
  private static boolean namesClient(ClientId client) {
    return !client.equals(ClientId.PLATFORM);
  }

  private static Map<String, String> entry(String key, String value) {
    Map<String, String> entry = new LinkedHashMap<>();
    entry.put("key", key);
    entry.put("value", value);
    return entry;
  }

  private String serialize(Map<String, Object> payload) {
    return mapper.writeValueAsString(payload);
  }

  // ---- insert ------------------------------------------------------------------------------

  private record Row(
      String id, String type, @Nullable String group, String payload, String clientId) {}

  private void insert(Tx tx, List<Row> rows) throws SQLException {
    Instant written = clock.instant();
    Timestamp now = Timestamp.from(written);
    String headers = traceHeaders(written);
    try (PreparedStatement statement = tx.connection().prepareStatement(INSERT_SQL)) {
      for (Row row : rows) {
        statement.setString(1, row.id());
        statement.setString(2, row.type());
        statement.setString(3, row.group());
        statement.setString(4, row.payload());
        statement.setInt(5, STATUS_PENDING);
        statement.setTimestamp(6, now);
        statement.setTimestamp(7, now);
        statement.setString(8, row.clientId());
        statement.setInt(9, row.payload().getBytes(StandardCharsets.UTF_8).length);
        if (headers == null) {
          statement.setNull(10, Types.OTHER);
        } else {
          statement.setObject(10, headers, Types.OTHER);
        }
        statement.addBatch();
      }
      statement.executeBatch();
    }
  }

  /**
   * The value of a row's {@code headers} column: the trace context of the span that writes the
   * row, with the instant it was written in the {@code tracestate} (tracing contract, section 5),
   * or null outside a trace. The context is never part of the payload, because the payload is the
   * batch item and a batch endpoint may refuse an item with a key it does not know.
   */
  private @Nullable String traceHeaders(Instant written) {
    Optional<SpanContext> active = Trace.context();
    if (active.isEmpty()) {
      return null;
    }
    Map<String, String> headers = new LinkedHashMap<>();
    headers.put(TraceHeaders.TRACEPARENT, active.get().traceparent());
    headers.put(TraceHeaders.TRACESTATE, TraceHeaders.stateWrittenAt(active.get().state(), written));
    return mapper.writeValueAsString(headers);
  }
}
