package io.logres.seroni.workflow;

import tools.jackson.databind.JsonNode;

/**
 * Wire payload of a workflow dispatch job delivered to the {@code workflows} endpoint or a JVM
 * Function handler.
 *
 * @param runId workflow run id ({@code wfr_<TSID>})
 * @param workflow workflow kind name
 * @param action {@code "wake"} or {@code "deadline"}
 * @param seq monotonic {@code dispatch_seq} for wake jobs (0 for deadline)
 */
public record WorkflowDelivery(String runId, String workflow, String action, long seq) {

  public static final String ACTION_WAKE = "wake";
  public static final String ACTION_DEADLINE = "deadline";

  /** Parses a {@link WorkflowDelivery} from JSON text. */
  public static WorkflowDelivery fromJson(String json) {
    return WorkflowJson.MAPPER.readValue(json, WorkflowDelivery.class);
  }

  /** Parses a {@link WorkflowDelivery} from a Jackson {@link JsonNode}. */
  public static WorkflowDelivery fromJson(JsonNode node) {
    return WorkflowJson.MAPPER.treeToValue(node, WorkflowDelivery.class);
  }

  /** Serialises this delivery payload to JSON. */
  public String toJson() {
    return WorkflowJson.MAPPER.writeValueAsString(this);
  }
}
