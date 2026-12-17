package io.logres.seroni.flowcatalyst;

import io.logres.seroni.config.Config;
import io.logres.seroni.core.App;
import io.logres.seroni.core.Boot;
import io.logres.seroni.core.Problem;
import io.logres.seroni.core.StartupException;
import io.logres.seroni.workflow.WorkflowDelivery;
import io.logres.seroni.workflow.WorkflowDisposition;
import io.logres.seroni.workflow.WorkflowViews;
import io.logres.seroni.workflow.Workflows;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;

/**
 * Platform receiver and definition sync bridge for durable workflows ({@code
 * docs/contracts/workflows.md}; Go's {@code flowcatalyst.ServeWorkflows}).
 *
 * <p>Registers the named dispatch endpoint {@code workflows} for {@code {application}:workflow:*},
 * contributes the {@code {application}:workflow:run:ended} event type, and exposes {@link
 * #processDefinitions(String, Workflows)} so every workflow's deterministic Mermaid {@code
 * stateDiagram-v2} syncs to the platform as a {@link Definition.Process}.
 */
public final class WorkflowReceiver {

  public static final String ID = "workflow-receiver";

  static final String ENDED_NAME = "Workflow run ended";
  static final String ENDED_DESCRIPTION =
      "A durable workflow reached a terminal state (COMPLETED, FAILED, or CANCELLED). Carries ids,"
          + " workflow kind, version, states, error code, and timestamps; never payload data or"
          + " error messages.";

  private static final Logger LOG = LoggerFactory.getLogger(WorkflowReceiver.class);

  private WorkflowReceiver() {}

  /** Declares the {@code {app}:workflow:run:ended} event type for linear assembly. */
  public static void declare(App app) {
    app.module(ID)
        .contribute(
            ApplicationEventType.class,
            new ApplicationEventType(ID, ":workflow:run:ended", ENDED_NAME, ENDED_DESCRIPTION));
  }

  /**
   * Builds {@link Definition.Process} entries (containing deterministic Mermaid {@code
   * stateDiagram-v2}) for every workflow registered on {@code workflows}.
   */
  public static List<Definition.Process> processDefinitions(String application, Workflows workflows) {
    List<WorkflowViews.DefinitionSummary> defs = workflows.definitions();
    List<Definition.Process> out = new ArrayList<>(defs.size());
    for (WorkflowViews.DefinitionSummary d : defs) {
      out.add(
          new Definition.Process(
              Workflows.processCode(application, d.name()),
              d.name(),
              d.description().isEmpty() ? null : d.description(),
              d.mermaid(),
              "mermaid",
              List.of("workflow")));
    }
    return out;
  }

  /** Mounts the {@code workflows} named dispatch endpoint and wires {@code workflows.deliverTo}. */
  public static void mount(Boot boot, PlatformClient client, Receivers receivers, Workflows workflows) {
    Config config = boot.config();
    if (!client.isEnabled()) {
      LOG.warn(
          "flowcatalyst: the module is disabled, so nothing delivers durable workflow dispatch jobs");
      return;
    }
    List<Problem> problems = new ArrayList<>();
    if (config.find(FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL).isEmpty()) {
      problems.add(
          Problem.of(
              FlowCatalyst.ID,
              FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL.key(),
              "required to run durable workflows: the platform delivers wake/deadline jobs to this service's receiver"));
    }
    if (!config.get(FlowCatalyst.RECEIVERS_ENABLED)) {
      problems.add(
          Problem.of(
              FlowCatalyst.ID,
              FlowCatalyst.RECEIVERS_ENABLED.key(),
              "must be true to run durable workflows"));
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }
    String application = client.application().value();
    try {
      workflows.deliverTo(application, receivers.dispatchTarget(Workflows.ENDPOINT_NAME));
    } catch (IllegalStateException | IllegalArgumentException e) {
      throw new StartupException(
          List.of(
              Problem.of(
                  FlowCatalyst.ID,
                  FlowCatalyst.SUBSCRIPTION_TARGET_BASE_URL.key(),
                  String.valueOf(e.getMessage()))));
    }
    receivers.onDispatch(
        Workflows.ENDPOINT_NAME,
        Workflows.jobCodePattern(application),
        (cx, delivery) -> {
          Optional<JsonNode> data = delivery.data();
          WorkflowDelivery d =
              data.isPresent()
                  ? WorkflowDelivery.fromJson(data.get())
                  : WorkflowDelivery.fromJson(new String(delivery.rawBody(), StandardCharsets.UTF_8));
          WorkflowDisposition out = workflows.deliver(cx, d);
          return out instanceof WorkflowDisposition.Retry retry
              ? DispatchResult.defer(retry.in())
              : DispatchResult.ack();
        });
  }
}
