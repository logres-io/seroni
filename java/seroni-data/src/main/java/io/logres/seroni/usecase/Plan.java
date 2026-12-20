package io.logres.seroni.usecase;

import java.util.ArrayList;
import java.util.List;

/**
 * What to write: aggregates to save or delete and the events that say what happened, append-only
 * rows, and optionally dispatch jobs for the platform. Applied by the runner in one transaction, in
 * this order. The first event is the use case's result.
 *
 * @param <E> the type of the first event
 * @param result the first event, returned to the caller on commit
 * @param steps the writes in order; the first one carries {@code result}
 * @param dispatchJobs dispatch jobs written to the outbox after the events (write-path contract,
 *     section 7a), in order
 * @param appends append-only rows ({@link #andAppend}), each written right after the step it
 *     follows, in the order they were added
 * @param pushes pushes to clients ({@link #andPush}), each written right after the step it follows
 *     (after the appends of that step), in the order they were added
 * @param moduleSteps the steps of framework modules ({@link #andStep}): outbox items, each written
 *     right after the step it follows (after its appends and pushes), and functions run after the
 *     commit; groups already opened, in the order they were added
 */
public record Plan<E extends DomainEvent>(
    E result,
    List<Step> steps,
    List<DispatchJob> dispatchJobs,
    List<Appended<?>> appends,
    List<Pushed> pushes,
    List<Placed> moduleSteps)
    implements Decision<E> {

  /** One write of a plan, with the event it produces. */
  public sealed interface Step permits Save, Delete, Emit {

    /**
     * The event this step produces.
     *
     * @return the event
     */
    DomainEvent event();
  }

  /**
   * Insert (version {@code 0}) or update (otherwise) an aggregate.
   *
   * @param <A> the aggregate type
   * @param aggregate the aggregate
   * @param repository its repository
   * @param event the event
   */
  public record Save<A extends Aggregate>(
      A aggregate, Repository<?, A> repository, DomainEvent event) implements Step {}

  /**
   * Delete an aggregate.
   *
   * @param <A> the aggregate type
   * @param aggregate the aggregate, at the version it was loaded with
   * @param repository its repository
   * @param event the event
   */
  public record Delete<A extends Aggregate>(
      A aggregate, Repository<?, A> repository, DomainEvent event) implements Step {}

  /**
   * An event without an aggregate change.
   *
   * @param event the event
   */
  public record Emit(DomainEvent event) implements Step {}

  /**
   * An append-only row of the plan ({@link #andAppend}).
   *
   * @param <R> the row type
   * @param after how many steps are written before it: the row is written right after step number
   *     {@code after} (1 for the first), so a row added after a {@code save} can refer to it
   * @param row the row
   * @param appender writes it
   */
  public record Appended<R>(int after, R row, Appender<? super R> appender) {

    /**
     * Writes the row with its appender.
     *
     * @param tx the attempt's transaction
     * @throws java.sql.SQLException on a database error
     */
    void write(Tx tx) throws java.sql.SQLException {
      appender.append(tx, row);
    }
  }

  /**
   * A push to clients of the plan ({@link #andPush}).
   *
   * @param after how many steps are written before it (1 for the first)
   * @param push the push
   */
  public record Pushed(int after, Push push) {}

  /**
   * A framework module's step of the plan ({@link #andStep}).
   *
   * @param after how many steps are written before it (1 for the first)
   * @param step an {@link ModuleStep.Item}, a {@link ModuleStep.Statement} or an {@link
   *     ModuleStep.AfterCommit}, never a group
   */
  public record Placed(int after, ModuleStep step) {

    /**
     * Refuses a group: {@link #andStep} opens groups.
     *
     * @throws IllegalArgumentException for a group
     */
    public Placed {
      if (step instanceof ModuleStep.Group) {
        throw new IllegalArgumentException("a group of module steps is opened by Plan.andStep");
      }
    }
  }

  /**
   * Copies the lists, and requires at least one step and appends that each follow one.
   *
   * @throws IllegalArgumentException when there is no step (a plan of appends only is refused: the
   *     audit row needs a subject and the use case a result event), or an append's position is not
   *     after a step, or the positions go backwards
   */
  public Plan {
    steps = List.copyOf(steps);
    dispatchJobs = List.copyOf(dispatchJobs);
    appends = List.copyOf(appends);
    pushes = List.copyOf(pushes);
    moduleSteps = List.copyOf(moduleSteps);
    if (steps.isEmpty()) {
      throw new IllegalArgumentException(
          appends.isEmpty()
              ? "a plan carries at least one event"
              : "a plan carries at least one event; appends alone are not a plan (an append is never the audit row's subject)");
    }
    int last = 1;
    for (Appended<?> a : appends) {
      if (a.after() < last || a.after() > steps.size()) {
        throw new IllegalArgumentException(
            "an append follows a step: position " + a.after() + " of " + steps.size() + " steps");
      }
      last = a.after();
    }
    last = 1;
    for (Pushed p : pushes) {
      if (p.after() < last || p.after() > steps.size()) {
        throw new IllegalArgumentException(
            "a push follows a step: position " + p.after() + " of " + steps.size() + " steps");
      }
      last = p.after();
    }
    last = 1;
    for (Placed m : moduleSteps) {
      if (m.after() < last || m.after() > steps.size()) {
        throw new IllegalArgumentException(
            "a module step follows a step: position " + m.after() + " of " + steps.size() + " steps");
      }
      last = m.after();
    }
  }

  /**
   * A plan without module steps.
   *
   * @param result the first event
   * @param steps the writes in order
   * @param dispatchJobs the dispatch jobs
   * @param appends the append-only rows
   * @param pushes the pushes
   */
  public Plan(
      E result,
      List<Step> steps,
      List<DispatchJob> dispatchJobs,
      List<Appended<?>> appends,
      List<Pushed> pushes) {
    this(result, steps, dispatchJobs, appends, pushes, List.of());
  }

  /**
   * A plan with appends and no pushes.
   *
   * @param result the first event
   * @param steps the writes in order
   * @param dispatchJobs the dispatch jobs
   * @param appends the append-only rows
   */
  public Plan(E result, List<Step> steps, List<DispatchJob> dispatchJobs, List<Appended<?>> appends) {
    this(result, steps, dispatchJobs, appends, List.of(), List.of());
  }

  /**
   * A plan without appends.
   *
   * @param result the first event
   * @param steps the writes in order
   * @param dispatchJobs the dispatch jobs
   */
  public Plan(E result, List<Step> steps, List<DispatchJob> dispatchJobs) {
    this(result, steps, dispatchJobs, List.of(), List.of(), List.of());
  }

  /**
   * A plan without dispatch jobs or appends.
   *
   * @param result the first event
   * @param steps the writes in order
   */
  public Plan(E result, List<Step> steps) {
    this(result, steps, List.of(), List.of(), List.of(), List.of());
  }

  /**
   * A plan that saves an aggregate.
   *
   * @param <A> the aggregate type
   * @param <E> the event type
   * @param aggregate the aggregate
   * @param repository its repository
   * @param event the result event
   * @return the plan
   */
  public static <A extends Aggregate, E extends DomainEvent> Plan<E> save(
      A aggregate, Repository<?, A> repository, E event) {
    return new Plan<>(event, List.of(new Save<>(aggregate, repository, event)));
  }

  /**
   * A plan that deletes an aggregate.
   *
   * @param <A> the aggregate type
   * @param <E> the event type
   * @param aggregate the aggregate
   * @param repository its repository
   * @param event the result event
   * @return the plan
   */
  public static <A extends Aggregate, E extends DomainEvent> Plan<E> delete(
      A aggregate, Repository<?, A> repository, E event) {
    return new Plan<>(event, List.of(new Delete<>(aggregate, repository, event)));
  }

  /**
   * A plan that only emits an event.
   *
   * @param <E> the event type
   * @param event the result event
   * @return the plan
   */
  public static <E extends DomainEvent> Plan<E> emit(E event) {
    return new Plan<>(event, List.of(new Emit(event)));
  }

  /**
   * Adds saving another aggregate.
   *
   * @param <A> the aggregate type
   * @param aggregate the aggregate
   * @param repository its repository
   * @param event its event
   * @return the extended plan
   */
  public <A extends Aggregate> Plan<E> andSave(
      A aggregate, Repository<?, A> repository, DomainEvent event) {
    return with(new Save<>(aggregate, repository, event));
  }

  /**
   * Adds deleting another aggregate.
   *
   * @param <A> the aggregate type
   * @param aggregate the aggregate
   * @param repository its repository
   * @param event its event
   * @return the extended plan
   */
  public <A extends Aggregate> Plan<E> andDelete(
      A aggregate, Repository<?, A> repository, DomainEvent event) {
    return with(new Delete<>(aggregate, repository, event));
  }

  /**
   * Adds another event with no aggregate change.
   *
   * @param event the event
   * @return the extended plan
   */
  public Plan<E> andEmit(DomainEvent event) {
    return with(new Emit(event));
  }

  /**
   * Adds a dispatch job, written to the outbox in the same transaction (write-path contract,
   * section 7a). The platform's outbox processor delivers it to {@code /api/dispatch-jobs/batch}.
   *
   * @param job the job
   * @return the extended plan
   */
  public Plan<E> andDispatch(DispatchJob job) {
    List<DispatchJob> more = new ArrayList<>(dispatchJobs);
    more.add(job);
    return new Plan<>(result, steps, more, appends, pushes, moduleSteps);
  }

  /**
   * Adds an append-only row, written in the same transaction right after the steps added so far
   * (so it may refer to an aggregate saved before it) and before any step added later. An append
   * is not an aggregate: it is never loaded, never version-checked, never the audit row's subject,
   * and produces no event. Use it for rows that are only ever inserted (an activity log, a
   * projection, a live-update record); a record the application later changes is an aggregate.
   *
   * @param <R> the row type
   * @param row the row
   * @param appender writes it
   * @return the extended plan
   */
  public <R> Plan<E> andAppend(R row, Appender<? super R> appender) {
    List<Appended<?>> more = new ArrayList<>(appends);
    more.add(new Appended<>(steps.size(), row, appender));
    return new Plan<>(result, steps, dispatchJobs, more, pushes, moduleSteps);
  }

  /**
   * Adds a push to clients (push contract, sections 2 and 18): a small signal for the browsers, apps
   * and devices listening on the push's topic, written as a {@code PUSH} row of the outbox in the
   * same transaction right after the steps added so far, for the context's client, and delivered by
   * the Logres push gateway only if the transaction commits. It is not an event: it is not audited,
   * is never the use case's result and does not count toward "every plan carries an event". A failed
   * attempt writes none. A push over
   * {@code push.max-data-bytes} fails the run as {@code INTERNAL} / {@code INVALID_PUSH}; a failure
   * writing it is {@code INTERNAL} at step {@code PUSH}.
   *
   * @param push the push ({@link Push#of})
   * @return the extended plan
   */
  public Plan<E> andPush(Push push) {
    List<Pushed> more = new ArrayList<>(pushes);
    more.add(new Pushed(steps.size(), push));
    return new Plan<>(result, steps, dispatchJobs, appends, more, moduleSteps);
  }

  /**
   * Adds a framework module's step (write-path contract section 7, amendments 2026-12-04), placed
   * right after the steps added so far: an outbox item of the module's type or a statement of the
   * module's own (written after that step's appends and pushes, in the attempt's transaction, in the
   * order they were added), or a function run after the commit. A group is opened here, its steps in
   * order. A module step is not an event: a plan still carries
   * its event, and a {@link Decision#noChange()} carries no step. An application adds the step a
   * module returned (metering's {@code Meters.record}, mail's {@code Mails.mail}, a document link's
   * {@code addTo}) and never makes one.
   *
   * @param step the module's step
   * @return the extended plan
   */
  public Plan<E> andStep(ModuleStep step) {
    List<Placed> more = new ArrayList<>(moduleSteps);
    for (ModuleStep s : step.flatten()) {
      more.add(new Placed(steps.size(), s));
    }
    return new Plan<>(result, steps, dispatchJobs, appends, pushes, more);
  }

  /**
   * Merges another plan into this one, preserving this plan's result event and appending the other
   * plan's steps, dispatch jobs, appends, pushes and module steps in order. All writes commit
   * atomically in one transaction. Neither plan is mutated.
   *
   * @param other the plan to append
   * @return the merged plan
   */
  public Plan<E> andPlan(Plan<?> other) {
    int offset = steps.size();
    List<Step> moreSteps = new ArrayList<>(steps);
    moreSteps.addAll(other.steps());
    List<DispatchJob> moreJobs = new ArrayList<>(dispatchJobs);
    moreJobs.addAll(other.dispatchJobs());
    List<Appended<?>> moreAppends = new ArrayList<>(appends);
    for (Appended<?> a : other.appends()) {
      moreAppends.add(shift(a, offset));
    }
    List<Pushed> morePushes = new ArrayList<>(pushes);
    for (Pushed p : other.pushes()) {
      morePushes.add(new Pushed(offset + p.after(), p.push()));
    }
    List<Placed> moreModules = new ArrayList<>(moduleSteps);
    for (Placed m : other.moduleSteps()) {
      moreModules.add(new Placed(offset + m.after(), m.step()));
    }
    return new Plan<>(result, moreSteps, moreJobs, moreAppends, morePushes, moreModules);
  }

  /**
   * Merges another decision into this plan: a {@link Plan} is merged via {@link #andPlan}, a
   * {@link NoChange} leaves this plan unchanged, and a {@link Rejected} throws {@link
   * IllegalArgumentException} (handle rejections before merging).
   *
   * @param other the decision to merge
   * @return the merged plan
   */
  public Plan<E> andDecision(Decision<?> other) {
    return switch (other) {
      case Plan<?> plan -> andPlan(plan);
      case NoChange<?> ignored -> this;
      case Rejected<?> rejected ->
          throw new IllegalArgumentException(
              "cannot merge a rejected decision (" + rejected.error().code() + ") into a plan");
    };
  }

  private static <R> Appended<R> shift(Appended<R> a, int offset) {
    return new Appended<>(offset + a.after(), a.row(), a.appender());
  }

  private Plan<E> with(Step step) {
    List<Step> more = new ArrayList<>(steps);
    more.add(step);
    return new Plan<>(result, more, dispatchJobs, appends, pushes, moduleSteps);
  }
}
