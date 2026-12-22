package io.logres.seroni.workflow;

import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * One attempt of a state's handler.
 *
 * @param run the run as the attempt began; its outcome counts only while the run is still there
 * @param spec the workflow
 * @param state the state
 * @param data the state data the handler gets
 * @param meta the run's metadata the handler gets
 * @param signal the signal being handled, for a wait state
 * @param startedAt when it began, on the application clock
 * @param began when the delivery began
 */
record Attempt<D>(
    RunRow run,
    WorkflowSpec<?, D, ?> spec,
    WorkflowSpec.StateDef<D> state,
    D data,
    RunMeta meta,
    @Nullable Signal<D> signal,
    Instant startedAt,
    Instant began) {

  /** A stored signal and the wait it answers. */
  record Signal<D>(WaitSpec<D> waitSpec, String token, RunStore.StoredSignal stored) {}

  int number() {
    return run.stateAttempts() + 1;
  }

  @Nullable String signalToken() {
    return signal == null ? null : signal.token();
  }

  @Nullable String actor() {
    return signal == null ? null : signal.stored().resumedBy();
  }
}
