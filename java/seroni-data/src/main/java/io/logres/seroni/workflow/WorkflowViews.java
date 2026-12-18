package io.logres.seroni.workflow;

import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.EventMetadata;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;

/** Public read models, query filters, and domain events exposed by {@link Workflows}. */
public final class WorkflowViews {

  private WorkflowViews() {}

  /** Summary of a single active or claimed wait token on a run. */
  public record WaitView(
      String token,
      @Nullable String stateName,
      boolean waiting,
      @Nullable Instant timeoutAt,
      @Nullable String assigneeRole,
      @Nullable String assigneePrincipal,
      @Nullable String label,
      Instant createdAt) {}

  /** Safe summary view of a workflow run (never includes raw input/data/output payloads). */
  public record RunView(
      String id,
      String clientId,
      String workflow,
      int version,
      RunState state,
      String currentState,
      @Nullable String stage,
      List<Stage> stages,
      @Nullable String startedBy,
      String correlationId,
      int transitions,
      int stateAttempts,
      @Nullable Instant wakeAt,
      @Nullable Instant deadlineAt,
      Instant createdAt,
      @Nullable Instant startedAt,
      Instant updatedAt,
      @Nullable Instant finishedAt,
      boolean cancelRequested,
      @Nullable String cancelReason,
      @Nullable String errorCode,
      @Nullable String errorMessage,
      Map<String, String> attributes,
      List<WaitView> activeWaits,
      @Nullable String topic) {}

  /** One recorded state transition or retry in a run's execution waterfall. */
  public record TransitionView(
      int seq,
      String stateName,
      StateKind stateKind,
      String outcome,
      @Nullable String nextState,
      @Nullable String token,
      int attempt,
      @Nullable String errorCode,
      @Nullable String errorMessage,
      @Nullable Instant sleepUntil,
      @Nullable String resumedBy,
      Instant startedAt,
      Instant finishedAt,
      long durationMs) {}

  /** Detailed operator view of a run, including its transition history and run-highlighted Mermaid. */
  public record RunDetail(RunView run, List<TransitionView> transitions, String mermaid) {}

  /**
   * Revealed payload view (gated behind {@code {app}:admin:workflows:inspect-payload}, audited, and
   * served with {@code Cache-Control: no-store}).
   */
  public record PayloadView(
      String id,
      @Nullable String inputJson,
      @Nullable String dataJson,
      @Nullable String outputJson,
      @Nullable String pinnedFlagsJson,
      @Nullable String errorMessage) {}

  /** One waiting run surfaced for business inboxes ({@link Workflows#pendingWaits}). */
  public record PendingWait(
      String runId,
      String workflow,
      String currentState,
      String token,
      @Nullable String assigneeRole,
      @Nullable String assigneePrincipal,
      @Nullable String label,
      @Nullable Instant timeoutAt,
      Instant createdAt,
      Map<String, String> attributes) {}

  /** Summary of a registered workflow definition including its deterministic Mermaid diagram. */
  public record DefinitionSummary(
      String name,
      String description,
      int version,
      String initialState,
      List<String> states,
      List<Stage> stages,
      boolean purgeWhenFinished,
      boolean allowManualSignal,
      String mermaid) {}

  /** Filter for listing workflow runs. */
  public record ListFilter(
      @Nullable String workflow,
      @Nullable RunState state,
      @Nullable String attrKey,
      @Nullable String attrValue,
      boolean overdueOnly,
      int limit,
      @Nullable String after) {

    public static ListFilter defaults() {
      return new ListFilter(null, null, null, null, false, 20, null);
    }
  }

  /** Keyset-paginated list of workflow runs. */
  public record RunPage(List<RunView> items, @Nullable String nextCursor) {}

  /**
   * Domain event written atomically when any workflow reaches a terminal state ({@code
   * {app}:workflow:run:ended}). Carries identifiers, state, error code, and instants — never
   * payload data or error messages.
   */
  public record WorkflowEnded(
      EventMetadata metadata,
      String id,
      String workflow,
      int version,
      String state,
      String currentState,
      @Nullable String errorCode,
      @Nullable String startedBy,
      Instant createdAt,
      @Nullable Instant startedAt,
      Instant finishedAt)
      implements DomainEvent {}
}
