package io.logres.seroni.usecase;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.List;
import org.jspecify.annotations.Nullable;

/**
 * A step a framework module adds to a plan ({@link Plan#andStep}): an outbox row of a type the
 * module owns, a statement of the module's own, a function run after the commit, or several of
 * these given as one (write-path contract section 7, amendments 2026-12-04). None of them is an
 * event, an aggregate or an append: a module step is never the audit row's subject and never the
 * use case's result, and a plan still needs its event.
 *
 * <p>It is the modules' seam (metering's usage record, mail's row and its report, a document link's
 * row and the revocation of links). An application adds the step a module hands it and never makes
 * one itself: its own rows are aggregates or appends, and its after-commit work is a receiver of the
 * event.
 */
public sealed interface ModuleStep
    permits ModuleStep.Item, ModuleStep.Statement, ModuleStep.AfterCommit, ModuleStep.Group {

  /**
   * Writes an outbox row in the attempt's transaction, in plan order, for the {@code Context}'s
   * client, with no message group and the trace context in {@code headers}. A malformed item fails
   * the run as {@code INTERNAL} / {@code INVALID_OUTBOX_ITEM}, logged as a bug, before the
   * transaction begins; a failure to write it is {@code INTERNAL} / {@code OUTBOX}.
   *
   * @param item the row
   * @param written called once the row is written in the attempt's transaction (before the commit)
   */
  record Item(OutboxItem item, Runnable written) implements ModuleStep {}

  /**
   * Runs a framework module's own statement (a row of the module's table, or an update of its rows)
   * in the attempt's transaction, in plan order (write-path contract section 7, amendment
   * 2026-12-04; Go's {@code usecase.Statement}). It is bound to the client of the {@code Context} it
   * was made for: at step 3 a statement made for another client than the run's fails the run as
   * {@code INTERNAL} / {@code CROSS_CLIENT_WRITE}, and one without a function as {@code INTERNAL} /
   * {@code INVALID_STATEMENT}, both logged as bugs, before the transaction begins. Its function runs
   * once per attempt (under the savepoint of a joined run) and must touch rows of that client only.
   * What it throws is classified as an aggregate step's failure: a serialization failure or deadlock
   * is a conflict (the attempt runs again, {@code execute} included, so the module makes a new step),
   * a unique violation is {@code CONFLICT} / {@code UNIQUE_VIOLATION}, anything else {@code INTERNAL}
   * / {@code PERSIST}. It is never version-checked.
   *
   * <p>A statement may also name the audit row's subject ({@link #statementNaming}); only a framework
   * module does (the long-run start). The audit row is about the plan's first aggregate step if it
   * has one, else about the first statement that names a subject, else about the first event
   * (write-path contract section 7, "the audit subject").
   *
   * @param client the client it writes for
   * @param write the statement
   * @param subject the audit subject it names, or null when it names none
   */
  record Statement(ClientId client, Write write, @Nullable AuditSubject subject) implements ModuleStep {

    /**
     * A statement that names no audit subject.
     *
     * @param client the client it writes for
     * @param write the statement
     */
    public Statement(ClientId client, Write write) {
      this(client, write, null);
    }
  }

  /**
   * The audit subject a module's statement names: the entity type and id of the audit row. A
   * statement whose type or id is blank fails the run as {@code INTERNAL} / {@code
   * INVALID_STATEMENT}, before the transaction begins.
   *
   * @param entityType the audit row's entity type
   * @param entityId the audit row's entity id
   */
  record AuditSubject(String entityType, String entityId) {

    /**
     * Whether both parts are present.
     *
     * @return false when the type or the id is blank
     */
    public boolean valid() {
      return !entityType.isBlank() && !entityId.isBlank();
    }
  }

  /** The work of a {@link Statement}: SQL on the attempt's transaction. */
  @FunctionalInterface
  interface Write {

    /**
     * Runs the statement.
     *
     * @param tx the attempt's transaction
     * @throws SQLException on a database error; the attempt rolls back
     */
    void write(Tx tx) throws SQLException;
  }

  /**
   * Writes nothing; its function runs once after the run's transaction commits, in plan order with
   * the other such steps, before {@code run} returns, while the run's span is bound (so a line
   * logged in it carries {@code trace_id} and {@code span_id}). It runs for the attempt that
   * committed only: never for an attempt a conflict discarded, never when the run fails. In a joined
   * run it runs when the run's savepoint is released, and the caller's transaction may still roll
   * back afterwards. An exception it throws is logged at ERROR and the run stays committed.
   * The run waits for it, so it should be quick; the mail module's direct send (smtp, custom
   * driver) is the one that waits on a network call, bounded by the sender's timeout.
   *
   * @param fn the function
   */
  record AfterCommit(Runnable fn) implements ModuleStep {}

  /**
   * Several steps given as one, put in its place in order by {@link Plan#andStep}, so a module whose
   * one thing needs two steps (a mail: its row, then its report) hands the caller one value.
   *
   * @param steps the steps, in order
   */
  record Group(List<ModuleStep> steps) implements ModuleStep {

    /** Copies the list; a null step is refused. */
    public Group {
      steps = List.copyOf(steps);
    }
  }

  /**
   * The step that writes {@code item}.
   *
   * @param item the row
   * @param written called once it is written in the attempt's transaction
   * @return the step
   */
  static ModuleStep item(OutboxItem item, Runnable written) {
    return new Item(item, written);
  }

  /**
   * The step that writes {@code item}, with nothing to call once it is written.
   *
   * @param item the row
   * @return the step
   */
  static ModuleStep item(OutboxItem item) {
    return new Item(item, () -> {});
  }

  /**
   * The step that runs a module's own statement in the attempt's transaction, for {@code context}'s
   * client.
   *
   * @param context the Context the statement is made for; a run of another client refuses it
   * @param write the statement
   * @return the step
   */
  static ModuleStep statement(Context context, Write write) {
    return new Statement(context.client(), write);
  }

  /**
   * The step that runs a module's own statement and names the audit row's subject (write-path
   * contract section 7, "the audit subject"; Go's {@code usecase.StatementNaming}). The subject is
   * used when the plan has no aggregate step; an aggregate step always outranks it. For framework
   * modules only: an application's own rows are aggregates.
   *
   * @param context the Context the statement is made for; a run of another client refuses it
   * @param entityType the audit row's entity type, not blank
   * @param entityId the audit row's entity id, not blank
   * @param write the statement
   * @return the step
   */
  static ModuleStep statementNaming(Context context, String entityType, String entityId, Write write) {
    return new Statement(context.client(), write, new AuditSubject(entityType, entityId));
  }

  /**
   * The step that runs {@code fn} after the commit.
   *
   * <p>In a run of its own, {@code fn} runs after that run's commit and before {@code run}
   * returns. In a run joined to the caller's transaction it runs after the <em>caller's</em>
   * commit, that is after the joined {@code run} has returned, once and in order with the other
   * functions of the transaction; it never runs if the caller rolls back, or if the run was rolled
   * back to its savepoint. In both it runs with the run's span as the active span, and a {@link
   * RuntimeException} it throws is logged at ERROR and does not stop the others.
   *
   * @param fn the function
   * @return the step
   */
  static ModuleStep afterCommit(Runnable fn) {
    return new AfterCommit(fn);
  }

  /**
   * One step that stands for {@code steps}, in order.
   *
   * @param steps the steps
   * @return the group
   */
  static ModuleStep steps(ModuleStep... steps) {
    return new Group(List.of(steps));
  }

  /**
   * The steps this one stands for: itself, or a group's steps, groups opened in order.
   *
   * @return the item, statement and after-commit steps, in order
   */
  default List<ModuleStep> flatten() {
    List<ModuleStep> into = new ArrayList<>();
    flattenInto(this, into);
    return into;
  }

  private static void flattenInto(ModuleStep step, List<ModuleStep> into) {
    if (step instanceof Group group) {
      for (ModuleStep s : group.steps()) {
        flattenInto(s, into);
      }
    } else {
      into.add(step);
    }
  }
}
