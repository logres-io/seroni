package io.logres.seroni.workflow;

import com.fasterxml.jackson.annotation.JsonAlias;
import com.fasterxml.jackson.annotation.JsonIgnoreProperties;
import com.fasterxml.jackson.annotation.JsonInclude;
import tools.jackson.databind.JsonNode;

/**
 * Wire payload of a workflow dispatch job delivered to the {@code workflows} endpoint or a JVM
 * Function handler: {@code {"run": "wfr_…", "seq": 3}} for a wake and {@code {"run": "wfr_…",
 * "deadline": true}} for the overall-deadline job, the same in every language.
 *
 * <p>A payload written by an earlier release ({@code runId}, {@code workflow}, {@code action}) is
 * still read, so jobs that were in flight over an upgrade are not lost.
 *
 * @param run workflow run id ({@code wfr_<TSID>})
 * @param seq the {@code dispatch_seq} this wake was written for (0 for a deadline job)
 * @param deadline true for the overall-deadline job
 */
@JsonIgnoreProperties(ignoreUnknown = true)
@JsonInclude(JsonInclude.Include.NON_DEFAULT)
public record WorkflowDelivery(
    @JsonAlias("runId") String run, long seq, boolean deadline) {

  /** A wake for {@code run} written at {@code seq}. */
  public static WorkflowDelivery wake(String run, long seq) {
    return new WorkflowDelivery(run, seq, false);
  }

  /** The overall-deadline delivery for {@code run}. */
  public static WorkflowDelivery deadline(String run) {
    return new WorkflowDelivery(run, 0, true);
  }

  /** Parses a {@link WorkflowDelivery} from JSON text. */
  public static WorkflowDelivery fromJson(String json) {
    return withLegacyAction(WorkflowJson.MAPPER.readValue(json, WorkflowDelivery.class), WorkflowJson.MAPPER.readTree(json));
  }

  /** Parses a {@link WorkflowDelivery} from a Jackson {@link JsonNode}. */
  public static WorkflowDelivery fromJson(JsonNode node) {
    return withLegacyAction(WorkflowJson.MAPPER.treeToValue(node, WorkflowDelivery.class), node);
  }

  private static WorkflowDelivery withLegacyAction(WorkflowDelivery d, JsonNode node) {
    return "deadline".equals(node.path("action").asString("")) ? deadline(d.run()) : d;
  }

  /** Serialises this delivery payload to JSON. */
  public String toJson() {
    return WorkflowJson.MAPPER.writeValueAsString(this);
  }
}
