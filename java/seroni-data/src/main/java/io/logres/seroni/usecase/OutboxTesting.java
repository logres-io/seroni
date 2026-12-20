package io.logres.seroni.usecase;

import io.logres.seroni.database.Database;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Typed test helpers for asserting on {@code outbox_messages} rows without repeating double-decoded
 * {@code (payload::jsonb ->> 'data')::jsonb} SQL queries in every test.
 */
public final class OutboxTesting {

  private static final ObjectMapper MAPPER = new ObjectMapper();
  private static final TypeReference<Map<String, String>> STRING_MAP = new TypeReference<>() {};
  private static final TypeReference<Map<String, Object>> OBJECT_MAP = new TypeReference<>() {};

  private OutboxTesting() {}

  /**
   * One decoded {@code EVENT} row from {@code outbox_messages}.
   *
   * @param <T> decoded event data type
   * @param id outbox row id
   * @param type event type code
   * @param source event source
   * @param subject event subject
   * @param correlationId correlation id
   * @param causationId causation id, or null
   * @param deduplicationId deduplication / event id
   * @param messageGroup message group
   * @param clientCode client code, or null
   * @param data decoded event data payload
   * @param rawData raw JSON text of the {@code data} field
   * @param headers decoded trace headers map, or empty
   */
  public record OutboxEvent<T>(
      String id,
      String type,
      String source,
      String subject,
      String correlationId,
      @Nullable String causationId,
      String deduplicationId,
      String messageGroup,
      @Nullable String clientCode,
      T data,
      String rawData,
      Map<String, String> headers) {}

  /**
   * One decoded {@code AUDIT_LOG} row from {@code outbox_messages}.
   *
   * @param id outbox row id
   * @param entityType entity type
   * @param entityId entity id
   * @param operation use case operation name
   * @param operationData decoded operation data map, or null
   * @param principalId principal id, or null
   * @param clientCode client code, or null
   * @param correlationId correlation id
   */
  public record OutboxAuditLog(
      String id,
      String entityType,
      String entityId,
      String operation,
      @Nullable Map<String, Object> operationData,
      @Nullable String principalId,
      @Nullable String clientCode,
      String correlationId) {}

  /**
   * One decoded {@code PUSH} row from {@code outbox_messages} (push contract section 18).
   *
   * @param id outbox row id, which is also the payload's {@code pushId}
   * @param messageGroup message group, or null for a push written ungrouped
   * @param clientId the row's {@code client_id}, the context's client
   * @param topic the push's topic
   * @param type the push's type
   * @param data the push's data, the object itself
   * @param clientCode the client the payload names, or null for none
   * @param payloadText the payload as stored, byte for byte
   */
  public record OutboxPush(
      String id,
      @Nullable String messageGroup,
      @Nullable String clientId,
      String topic,
      String type,
      JsonNode data,
      @Nullable String clientCode,
      String payloadText) {}

  /**
   * Reads all {@code PUSH} rows from {@code outbox_messages} (oldest first, then in the order they
   * were written): what a test asserts on instead of a push stream, since a service hosts none.
   *
   * @param db database holding {@code outbox_messages}
   * @return the push rows
   * @throws Exception on SQL or JSON error
   */
  public static List<OutboxPush> pushes(Database db) throws Exception {
    List<OutboxPush> out = new ArrayList<>();
    try (Connection conn = db.pooledDataSource().getConnection();
        PreparedStatement ps =
            conn.prepareStatement(
                "SELECT id, message_group, client_id, payload FROM outbox_messages WHERE type = 'PUSH' ORDER BY created_at, ctid");
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        String payload = rs.getString(4);
        JsonNode root = MAPPER.readTree(payload);
        out.add(
            new OutboxPush(
                rs.getString(1),
                rs.getString(2),
                rs.getString(3),
                textOrEmpty(root, "topic"),
                textOrEmpty(root, "type"),
                root.path("data"),
                textOrNull(root, "clientCode"),
                payload));
      }
    }
    return out;
  }

  /**
   * Reads all {@code EVENT} rows matching {@code eventType} (oldest first) and decodes each row's
   * double-encoded {@code data} JSON into {@code dataClass}.
   *
   * @param <T> target data class
   * @param db database holding {@code outbox_messages}
   * @param eventType event type to filter by
   * @param dataClass target class for event {@code data}
   * @return matching events in creation order
   * @throws Exception on SQL or JSON error
   */
  public static <T> List<OutboxEvent<T>> eventsOf(
      Database db, EventType eventType, Class<T> dataClass) throws Exception {
    return eventsOf(db, eventType.type(), dataClass);
  }

  /**
   * Reads all {@code EVENT} rows matching {@code eventTypeCode} (oldest first) and decodes each
   * row's double-encoded {@code data} JSON into {@code dataClass}.
   *
   * @param <T> target data class
   * @param db database holding {@code outbox_messages}
   * @param eventTypeCode event type string to filter by
   * @param dataClass target class for event {@code data}
   * @return matching events in creation order
   * @throws Exception on SQL or JSON error
   */
  public static <T> List<OutboxEvent<T>> eventsOf(
      Database db, String eventTypeCode, Class<T> dataClass) throws Exception {
    List<OutboxEvent<T>> out = new ArrayList<>();
    try (Connection conn = db.pooledDataSource().getConnection();
        PreparedStatement ps =
            conn.prepareStatement(
                "SELECT id, payload, COALESCE(headers::text, '') FROM outbox_messages "
                    + "WHERE type = 'EVENT' ORDER BY created_at, id");
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        String id = rs.getString(1);
        String payload = rs.getString(2);
        String rawHeaders = rs.getString(3);
        JsonNode root = MAPPER.readTree(payload);
        String type = textOrEmpty(root, "type");
        if (!eventTypeCode.equals(type)) {
          continue;
        }
        String rawData = textOrEmpty(root, "data");
        T data = MAPPER.readValue(rawData, dataClass);
        Map<String, String> headers =
            rawHeaders != null && !rawHeaders.isEmpty()
                ? MAPPER.readValue(rawHeaders, STRING_MAP)
                : Map.of();
        out.add(
            new OutboxEvent<>(
                id,
                type,
                textOrEmpty(root, "source"),
                textOrEmpty(root, "subject"),
                textOrEmpty(root, "correlationId"),
                textOrNull(root, "causationId"),
                textOrEmpty(root, "deduplicationId"),
                textOrEmpty(root, "messageGroup"),
                textOrNull(root, "clientCode"),
                data,
                rawData,
                headers));
      }
    }
    return out;
  }

  /**
   * Asserts that exactly one {@code EVENT} row of {@code eventType} exists in
   * {@code outbox_messages} and returns it decoded into {@code dataClass}.
   *
   * @param <T> target data class
   * @param db database
   * @param eventType event type
   * @param dataClass target class
   * @return the single matching event
   * @throws Exception on SQL/JSON error or {@link AssertionError} when count != 1
   */
  public static <T> OutboxEvent<T> assertEmitted(
      Database db, EventType eventType, Class<T> dataClass) throws Exception {
    List<OutboxEvent<T>> found = eventsOf(db, eventType, dataClass);
    if (found.size() != 1) {
      throw new AssertionError(
          "OutboxTesting.assertEmitted: found "
              + found.size()
              + " "
              + eventType.type()
              + " event(s) in outbox_messages, want 1");
    }
    return found.getFirst();
  }

  /**
   * Asserts that zero {@code EVENT} rows of {@code eventType} exist in {@code outbox_messages}.
   *
   * @param db database
   * @param eventType event type
   * @throws Exception on SQL/JSON error or {@link AssertionError} when count != 0
   */
  public static void assertNoneEmitted(Database db, EventType eventType) throws Exception {
    List<OutboxEvent<JsonNode>> found = eventsOf(db, eventType, JsonNode.class);
    if (!found.isEmpty()) {
      throw new AssertionError(
          "OutboxTesting.assertNoneEmitted: found "
              + found.size()
              + " "
              + eventType.type()
              + " event(s) in outbox_messages, want 0");
    }
  }

  /**
   * Reads all {@code AUDIT_LOG} rows from {@code outbox_messages} (oldest first).
   *
   * @param db database
   * @return audit log entries
   * @throws Exception on SQL or JSON error
   */
  public static List<OutboxAuditLog> auditLogs(Database db) throws Exception {
    List<OutboxAuditLog> out = new ArrayList<>();
    try (Connection conn = db.pooledDataSource().getConnection();
        PreparedStatement ps =
            conn.prepareStatement(
                "SELECT id, payload FROM outbox_messages WHERE type = 'AUDIT_LOG' ORDER BY created_at, id");
        ResultSet rs = ps.executeQuery()) {
      while (rs.next()) {
        String id = rs.getString(1);
        JsonNode root = MAPPER.readTree(rs.getString(2));
        Map<String, Object> opData = null;
        JsonNode dataNode = root.get("operationData");
        if (dataNode != null && !dataNode.isNull()) {
          opData = MAPPER.convertValue(dataNode, OBJECT_MAP);
        }
        out.add(
            new OutboxAuditLog(
                id,
                textOrEmpty(root, "entityType"),
                textOrEmpty(root, "entityId"),
                textOrEmpty(root, "operation"),
                opData,
                textOrNull(root, "principalId"),
                textOrNull(root, "clientCode"),
                textOrEmpty(root, "correlationId")));
      }
    }
    return out;
  }

  private static String textOrEmpty(JsonNode node, String field) {
    JsonNode v = node.get(field);
    return v == null || v.isNull() ? "" : v.asString();
  }

  private static @Nullable String textOrNull(JsonNode node, String field) {
    JsonNode v = node.get(field);
    return v == null || v.isNull() ? null : v.asString();
  }
}
