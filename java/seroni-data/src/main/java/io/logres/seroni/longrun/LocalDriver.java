package io.logres.seroni.longrun;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.ContextPlacement;
import io.logres.seroni.context.CorrelationId;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Trace;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.BooleanSupplier;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Delivers the runs' dispatch jobs in this process (contract section 6a, {@link
 * LongRunModule.Builder#localDelivery()}). Made only by the module's boot, after the provider checked
 * that {@code APP_ENV} is local or test.
 */
final class LocalDriver {

  /** Bounds one poll, so that a run that never comes to rest cannot keep the loop from being stopped. */
  static final int MAX_DELIVERIES = 1000;

  /** The status the platform's outbox processor gives a row it has sent. */
  static final int HANDLED = 1;

  private static final String MARK_HANDLED = "UPDATE outbox_messages SET status = ?, updated_at = ? WHERE id = ? AND status = 0";

  private static final Logger LOG = LoggerFactory.getLogger(LocalDriver.class);

  private final LongRuns runs;
  private final @Nullable ApplicationCode application;

  /**
   * The jobs a delivery put off and when they are due again. Only the loop's thread reads and writes
   * it. It is not kept across a restart: a job that was put off is delivered again, and put off again
   * if it is still too early.
   */
  private final Map<String, java.time.Instant> notBefore = new HashMap<>();

  LocalDriver(LongRuns runs, String application) {
    this.runs = runs;
    ApplicationCode code = null;
    try {
      code = new ApplicationCode(application);
    } catch (IllegalArgumentException e) {
      // an application's name that is not an application code leaves the context without one
    }
    this.application = code;
  }

  /**
   * Delivers every job that is due by the application's clock, in the order written, and the jobs
   * those deliveries write, until none is due. A delivery that fails (the database is unavailable: a
   * 503 to the platform) ends the poll, and its job is delivered again at the next.
   */
  void poll(BooleanSupplier stopping) throws SQLException {
    for (int n = 0; n < MAX_DELIVERIES && !stopping.getAsBoolean(); n++) {
      List<JobRows.Row> jobs =
          JobRows.read(runs.dataSource(), true, target -> target.equals(LongRuns.LOCAL_TARGET.toString()));
      JobRows.Row job = JobRows.due(jobs, runs.clock().instant(), notBefore);
      if (job == null) {
        forget(jobs);
        return;
      }
      deliver(job);
    }
  }

  /** Drops the waits of jobs that are no longer pending. */
  private void forget(List<JobRows.Row> pending) {
    if (notBefore.isEmpty()) {
      return;
    }
    Set<String> still = new HashSet<>();
    for (JobRows.Row j : pending) {
      still.add(j.id());
    }
    notBefore.keySet().retainAll(still);
  }

  /**
   * Gives one job to {@link LongRuns#deliver} with the context a platform delivery would have (the
   * job's client and correlation id, a service principal, the job as the cause) and does what the
   * answer says: an acknowledged job's row is marked handled, a deferred one waits.
   */
  private void deliver(JobRows.Row job) throws SQLException {
    Context cx;
    Delivery d;
    try {
      cx =
          new Context(
              new ClientId(job.clientCode()),
              new PrincipalId(LongRuns.LOCAL_PRINCIPAL),
              PrincipalKind.SERVICE,
              application,
              new CorrelationId(job.correlationId()),
              job.id(),
              job.id(),
              Set.of());
      d = Delivery.fromJson(job.payload());
    } catch (RuntimeException e) {
      // not a row this module wrote: handled, so that it does not hold up the others
      LOG.atError()
          .addKeyValue("job", job.id())
          .addKeyValue("error", String.valueOf(e.getMessage()))
          .log("long run: the local driver cannot read a job row; skipped");
      handled(job);
      return;
    }
    Context context = cx;
    Delivery delivery = d;
    Disposition out =
        Trace.call(
            Kind.CONSUMER,
            "dispatch " + LongRuns.ENDPOINT_NAME + " local",
            List.of(Attr.string("fw.dispatch.job_id", job.id()), Attr.string("fw.dispatch.event_type", job.code())),
            span -> {
              ContextPlacement.place(span, context);
              try {
                return runs.deliver(context, delivery);
              } catch (SQLException | RuntimeException e) {
                span.fail(e);
                throw e;
              }
            });
    if (out instanceof Disposition.Retry retry) {
      notBefore.put(job.id(), runs.clock().instant().plus(retry.in()));
      return;
    }
    handled(job);
  }

  /**
   * Marks a job's outbox row as the platform's outbox processor marks a row it has sent, so the job
   * is not delivered again, in this process or after a restart.
   */
  private void handled(JobRows.Row job) throws SQLException {
    notBefore.remove(job.id());
    try (Connection c = runs.dataSource().getConnection()) {
      LongRuns.update(c, MARK_HANDLED, HANDLED, runs.clock().instant(), job.id());
    }
  }
}
