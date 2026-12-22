package io.logres.seroni.workflow;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import java.time.Instant;
import org.jspecify.annotations.Nullable;

/** One row of {@code fw_workflow_runs}, as {@link RunStore} read it. */
record RunRow(
    String id,
    ClientId client,
    String workflow,
    int version,
    RunState state,
    StateName currentState,
    String stage,
    @Nullable String startedBy,
    String correlationId,
    long dispatchSeq,
    int transitions,
    int stateAttempts,
    @Nullable Instant wakeAt,
    @Nullable Instant deadlineAt,
    boolean purgeWhenFinished,
    Instant createdAt,
    @Nullable Instant startedAt,
    Instant updatedAt,
    @Nullable Instant finishedAt,
    @Nullable String inputJson,
    @Nullable String dataJson,
    @Nullable String outputJson,
    @Nullable String pinnedFlagsJson,
    @Nullable String errorCode,
    @Nullable String errorMessage,
    @Nullable Instant pushedAt,
    @Nullable Instant cancelRequestedAt,
    @Nullable String cancelRequestedBy,
    @Nullable String cancelReason,
    @Nullable Instant purgedAt) {

  /**
   * Whether the run is still where it was when {@code earlier} was read: a run that has ended, or
   * has moved to another state or on to another entry into the same one, is not.
   */
  boolean isStillAt(RunRow earlier) {
    return !state.isTerminal()
        && transitions == earlier.transitions
        && currentState.equals(earlier.currentState);
  }

  /** The context the run's own work is done in: its client and correlation, the caller's principal. */
  Context contextFor(Context caller) {
    Context cx =
        Context.of(client).withCorrelationId(new CorrelationId(correlationId)).withExecutionId(id);
    PrincipalId p = caller.principal();
    if (p != null) {
      PrincipalKind kind = caller.principalKind();
      cx = kind != null ? cx.withPrincipal(p, kind) : cx.withPrincipal(p);
    }
    return cx;
  }
}
