package io.logres.seroni.longrun;

import io.logres.seroni.usecase.DomainEvent;
import io.logres.seroni.usecase.Plan;
import io.logres.seroni.usecase.UseCaseError;

/**
 * What {@link LongRuns#start} decided (contract section 5): a run that the use case's plan starts,
 * or the error the use case is refused with. Nothing is written until the plan commits.
 *
 * <pre>{@code
 * return switch (runs.start(context, ORDERS_EXPORT, new ExportParams(command.pages()))) {
 *   case Starting.Started started ->
 *       started.plan(new ExportRequested(events.metadata(context, REQUESTED, started.runId()), started.id()));
 *   case Starting.Refused refused -> Decision.reject(refused.error());
 * };
 * }</pre>
 */
public sealed interface Starting {

  /**
   * A run that a use case is about to start: its id, and the one plan step that writes it. In the
   * attempt's transaction the step refuses the use case with {@code BUSINESS_RULE} / {@code
   * LONG_RUN_LIMIT} when the client already has the kind's {@link Kind#maxActive} runs queued or
   * running, inserts the record as QUEUED, and writes the dispatch job that runs it and the timer of
   * its time limit to the outbox. The record and its jobs therefore exist exactly when the use case's
   * change committed.
   */
  final class Started implements Starting {

    private final LongRun run;

    Started(LongRun run) {
      this.run = run;
    }

    /**
     * The id the run will have: {@code run_<TSID>}. Put it in the use case's event so that the
     * caller can answer where the run is.
     *
     * @return the id
     */
    public String id() {
      return run.id().value();
    }

    /**
     * The id as an event's subject.
     *
     * @return the id
     */
    public RunId runId() {
      return run.id();
    }

    /**
     * A plan that starts the run, with the use case's event as its result. The start is a module
     * step, not an aggregate step: the audit row of the use case names the run (entity type {@code
     * LongRun}) because this plan has no aggregate step, and an aggregate added to the plan, before
     * or after the start, is the subject instead.
     *
     * @param <E> the event's type
     * @param event the use case's event, which the step carries
     * @return the plan
     */
    public <E extends DomainEvent> Plan<E> plan(E event) {
      return Plan.emit(event).andStep(run.runs().startStep(run));
    }

    /**
     * Adds the step that starts the run to a plan the use case has already made (every step of a
     * Java plan carries an event). An aggregate step of the plan, wherever it sits, remains the audit
     * row's subject.
     *
     * @param <E> the plan's result type
     * @param plan the plan
     * @param event the event the step carries
     * @return the extended plan
     */
    public <E extends DomainEvent> Plan<E> addTo(Plan<E> plan, DomainEvent event) {
      return plan.andEmit(event).andStep(run.runs().startStep(run));
    }

    @Override
    public String toString() {
      return "Started[" + id() + "]";
    }
  }

  /**
   * The start is refused: the use case fails with this error. It is {@code VALIDATION} / {@code
   * LONG_RUN_PARAMS_TOO_LARGE} when the parameters are larger than {@code
   * longrun.max-checkpoint-bytes}.
   *
   * @param error the error
   */
  record Refused(UseCaseError error) implements Starting {}
}
