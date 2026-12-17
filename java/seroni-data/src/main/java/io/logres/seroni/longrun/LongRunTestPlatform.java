package io.logres.seroni.longrun;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import java.sql.SQLException;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.jspecify.annotations.Nullable;

/**
 * Stands in for the platform in an application's tests of its long-running operations: it reads the
 * dispatch jobs of runs from the outbox and delivers them to the module in this process, the way the
 * platform delivers them to the named dispatch endpoint (the Go build's {@code longruntest}). It is
 * test support: in production the platform delivers the jobs, and nothing in a service polls the
 * outbox for them. Use it in a test that must decide what is delivered and when; do not use it
 * together with {@link LongRunModule.Builder#localDelivery()}.
 *
 * <pre>{@code
 * LongRunTestPlatform platform = LongRunTestPlatform.of(app.get(LongRuns.class), clock);
 * // ... run the use case that starts a run ...
 * int deliveries = platform.run(); // every job that is due, and the jobs those write
 * }</pre>
 *
 * <p>It is not safe for use by several threads at once.
 */
public final class LongRunTestPlatform {

  /** The principal the deliveries run as: the stand-in for the application's service account. */
  public static final String SERVICE_PRINCIPAL = "svc_longruntest";

  /** Bounds one {@link #run}: a run that never ends is a failed test, not a hung one. */
  static final int MAX_DELIVERIES = 10_000;

  /**
   * A dispatch job of a run as it lies in the outbox.
   *
   * @param id the job's id (the outbox row's)
   * @param code the job's code, {@code {application}:long-run:{kind}}
   * @param targetUrl where it is delivered
   * @param client the client the job names
   * @param delivery the job's payload
   * @param scheduledFor when the job may first be delivered; null for at once
   * @param messageGroup the job's message group; null for none
   */
  public record Job(
      String id,
      String code,
      String targetUrl,
      ClientId client,
      Delivery delivery,
      @Nullable Instant scheduledFor,
      @Nullable String messageGroup) {}

  private final LongRuns runs;
  private final InstantSource clock;
  private final Set<String> done = new HashSet<>();
  private final Map<String, Instant> notBefore = new HashMap<>();

  private LongRunTestPlatform(LongRuns runs, InstantSource clock) {
    this.runs = runs;
    this.clock = clock;
  }

  /**
   * A stand-in that delivers to the module the jobs found in its database's outbox.
   *
   * @param runs the module
   * @param clock the application's clock: a job with a scheduled time is delivered once the clock
   *     has reached it
   * @return the stand-in
   */
  public static LongRunTestPlatform of(LongRuns runs, InstantSource clock) {
    return new LongRunTestPlatform(runs, clock);
  }

  private List<JobRows.Row> rows() throws SQLException {
    List<JobRows.Row> out = new ArrayList<>();
    for (JobRows.Row row : JobRows.read(runs.dataSource(), false, t -> t.endsWith("/dispatch/" + LongRuns.ENDPOINT_NAME))) {
      if (!done.contains(row.id())) {
        out.add(row);
      }
    }
    return out;
  }

  private static Job jobOf(JobRows.Row row) {
    ClientId client;
    try {
      client = new ClientId(row.clientCode());
    } catch (IllegalArgumentException e) {
      throw new IllegalStateException("LongRunTestPlatform: outbox row " + row.id() + " names no client", e);
    }
    return new Job(
        row.id(), row.code(), row.targetUrl(), client, Delivery.fromJson(row.payload()), row.scheduledFor(), row.messageGroup());
  }

  /**
   * The jobs of runs in the outbox that have not been acknowledged, in the order they were written.
   *
   * @return the jobs
   * @throws SQLException on a database error
   */
  public List<Job> jobs() throws SQLException {
    List<Job> out = new ArrayList<>();
    for (JobRows.Row row : rows()) {
      out.add(jobOf(row));
    }
    return out;
  }

  /**
   * The context a delivery of the job runs with: the job's client and the service principal.
   *
   * @param job the job
   * @return the context
   */
  public Context context(Job job) {
    return Context.ofService(job.client(), new PrincipalId(SERVICE_PRINCIPAL));
  }

  /**
   * Delivers one job to the module, whether or not it is due, and returns what the module answered.
   * An acknowledged job is not listed by {@link #jobs} again; a deferred one is due again after the
   * wait; after an exception (a 503 in production) the job stays as it was, to be delivered again.
   *
   * @param job the job
   * @return the module's answer
   * @throws SQLException when the delivery could not be recorded
   */
  public Disposition deliver(Job job) throws SQLException {
    Disposition out = runs.deliver(context(job), job.delivery());
    if (out instanceof Disposition.Retry retry) {
      notBefore.put(job.id(), clock.instant().plus(retry.in()));
      return out;
    }
    done.add(job.id());
    return out;
  }

  /**
   * Delivers every job that is due by the clock, in the order written, and the jobs those deliveries
   * write, until none is due. A job scheduled for later (a retry after its backoff, the timer of a
   * time limit) stays in the outbox until the clock is moved past its time and this is called again.
   *
   * @return how many deliveries it made
   * @throws SQLException when a delivery could not be recorded
   * @throws IllegalStateException when the runs do not come to rest
   */
  public int run() throws SQLException {
    int n = 0;
    while (n < MAX_DELIVERIES) {
      JobRows.Row row = JobRows.due(rows(), clock.instant(), notBefore);
      if (row == null) {
        return n;
      }
      deliver(jobOf(row));
      n++;
    }
    throw new IllegalStateException(
        "LongRunTestPlatform: the runs did not come to rest: a step keeps continuing, or a job is deferred without end");
  }
}
