package io.logres.seroni.flowcatalyst.processmanager;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;

/**
 * Typed view of an incoming FlowCatalyst {@code DecisionRequest} ({@code
 * docs/contracts/process-managers.md} section 5.2).
 */
public record ProcessDecisionRequest(
    int protocolVersion,
    String processCode,
    int processVersion,
    @Nullable String scenarioCode,
    InstanceRef instance,
    TriggerRef trigger) {

  public record InstanceRef(
      String id,
      String clientId,
      @Nullable String clientCode,
      boolean isNew,
      String state,
      int version,
      String correlationId,
      Map<String, String> keys,
      List<String> flags,
      @Nullable JsonNode data,
      @Nullable Instant createdAt) {

    public @Nullable String key(String name) {
      return keys == null ? null : keys.get(name);
    }
  }

  public record TriggerRef(
      String kind,
      @Nullable String eventId,
      @Nullable String eventType,
      @Nullable Instant occurredAt,
      @Nullable String timeoutLabel,
      @Nullable JsonNode data) {}

  /** Typed instance view passed to strongly-typed Java event handlers. */
  public record TypedInstance<S>(InstanceRef raw, @Nullable S data) {
    public String id() { return raw.id(); }
    public String clientId() { return raw.clientId(); }
    public @Nullable String clientCode() { return raw.clientCode(); }
    public boolean isNew() { return raw.isNew(); }
    public String state() { return raw.state(); }
    public int version() { return raw.version(); }
    public String correlationId() { return raw.correlationId(); }
    public Map<String, String> keys() { return raw.keys() == null ? Map.of() : raw.keys(); }
    public @Nullable String key(String name) { return raw.key(name); }
    public List<String> flags() { return raw.flags() == null ? List.of() : raw.flags(); }
  }
}
