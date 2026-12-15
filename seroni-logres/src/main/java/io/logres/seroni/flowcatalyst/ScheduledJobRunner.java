package io.logres.seroni.flowcatalyst;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.ContextPlacement;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.context.PrincipalKind;
import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.LockStoreUnavailableException;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.locks.WithLockResult;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.SpanContext;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.Tracer;
import java.time.Duration;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Runs scheduled-job firings in the background (flowcatalyst contract, section 4): the overlap
 * lock, the timeout, and the completion report.
 *
 * <p>Each firing gets a virtual thread. Unless the firing is {@code concurrent}, that thread takes
 * {@code scheduled-job:{jobCode}} from the default lock instance with {@link LockStore#withLock}
 * (no wait), which refreshes the lease every third of its length while the handler runs. The
 * handler itself runs on a second virtual thread, so the first can bound it:
 *
 * <ul>
 *   <li>lock held elsewhere: the handler does not run; a tracked job is completed {@code FAILURE
 *       {skipped: true, reason: "lock-held"}};
 *   <li>lock lost while running: the handler's thread is interrupted, and a tracked job is
 *       completed {@code FAILURE} saying so; the lease never lapses unnoticed;
 *   <li>timeout: the handler's thread is interrupted and a tracked job is completed {@code FAILURE}
 *       at once, but the lock is held (and refreshed) until the handler really stops, so a run
 *       that ignores the interrupt never overlaps the next one;
 *   <li>lock store unavailable: the handler does not run (no exclusion means no run);
 *   <li>registered {@link JobOptions#alwaysConcurrent()} but the firing is not {@code concurrent}:
 *       the handler does not run, and a tracked job is completed {@code FAILURE {skipped: true,
 *       reason: "not-registered-for-exclusive-run"}}.
 * </ul>
 *
 * <p>The completion call is retried {@value #COMPLETION_RETRIES} times, the delay doubling from
 * {@code completion-retry-delay}, then logged at ERROR.
 *
 * <p>Each run is the root span of a trace of its own, {@code job {code}}, linked to the request
 * that delivered the firing (tracing contract, section 6.1).
 */
final class ScheduledJobRunner {

  private static final Logger LOG = LoggerFactory.getLogger(ScheduledJobRunner.class);

  /** Retries of a failed completion call, after the first attempt. */
  static final int COMPLETION_RETRIES = 3;

  /** The prefix of the overlap lock's name. */
  static final String LOCK_PREFIX = "scheduled-job:";

  private final PlatformClient platform;
  private final ApplicationCode application;
  private final @Nullable Locks locks;
  private final Duration defaultTimeout;
  private final Duration lockLease;
  private final Duration completionRetryDelay;
  private final Set<Thread> running = ConcurrentHashMap.newKeySet();
  private final Tracer tracer;
  private volatile boolean stopping;

  ScheduledJobRunner(
      PlatformClient platform,
      ApplicationCode application,
      @Nullable Locks locks,
      Duration defaultTimeout,
      Duration lockLease,
      Duration completionRetryDelay) {
    this(platform, application, locks, defaultTimeout, lockLease, completionRetryDelay, Tracer.none());
  }

  ScheduledJobRunner(
      PlatformClient platform,
      ApplicationCode application,
      @Nullable Locks locks,
      Duration defaultTimeout,
      Duration lockLease,
      Duration completionRetryDelay,
      Tracer tracer) {
    this.tracer = tracer;
    this.platform = platform;
    this.application = application;
    this.locks = locks;
    this.defaultTimeout = defaultTimeout;
    this.lockLease = lockLease;
    this.completionRetryDelay = completionRetryDelay;
  }

  /**
   * Starts a firing in the background, run as the application's service principal.
   *
   * @return false when the application is shutting down and nothing was started
   */
  boolean start(ScheduledJobFiring firing, Receivers.JobRegistration registration, PrincipalId principal) {
    if (stopping) {
      return false;
    }
    // the span of the request that delivered the firing; the run links back to it
    Optional<SpanContext> origin = Trace.context();
    Thread thread =
        Thread.ofVirtual()
            .name("fc-job-" + firing.jobCode())
            .unstarted(
                () -> {
                  try {
                    traced(firing, registration, principal, origin);
                  } catch (RuntimeException | Error e) {
                    LOG.error(
                        "flowcatalyst: scheduled job {} instance {} ended unexpectedly",
                        firing.jobCode(),
                        firing.instanceId(),
                        e);
                  } finally {
                    running.remove(Thread.currentThread());
                  }
                });
    running.add(thread);
    thread.start();
    return true;
  }

  /**
   * Interrupts every running firing and waits for them, up to a deadline. Firings interrupted this
   * way are reported as failed.
   *
   * @param drain how long to wait
   */
  void stop(Duration drain) {
    stopping = true;
    for (Thread t : running) {
      t.interrupt();
    }
    long deadline = System.nanoTime() + drain.toNanos();
    for (Thread t : running) {
      long left = deadline - System.nanoTime();
      if (left <= 0) {
        break;
      }
      try {
        t.join(Duration.ofNanos(left));
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        return;
      }
    }
  }

  /**
   * How many firings are running, for tests.
   *
   * @return the count
   */
  int running() {
    return running.size();
  }

  // ---- one firing --------------------------------------------------------------------------

  /**
   * A run outlives the {@code 202} that accepted it, so it is the root of a trace of its own,
   * {@code job {code}}, that links to that request; it is kept when the request was (tracing
   * contract, section 6.1). The run's context is placed beside it.
   */
  private void traced(
      ScheduledJobFiring firing,
      Receivers.JobRegistration registration,
      PrincipalId principal,
      Optional<SpanContext> origin) {
    // Contract section 4b: the service principal acts; the delivered instance is the cause.
    Context ctx =
        new Context(
            Receivers.PLATFORM_CLIENT,
            principal,
            PrincipalKind.SERVICE,
            application,
            firing.correlationId(),
            firing.instanceId(),
            firing.instanceId(),
            Set.of());
    Span span =
        tracer.root(
            Kind.CONSUMER,
            "job " + firing.jobCode(),
            origin.map(from -> Origin.linkedTo(from, true)).orElseGet(Origin::none),
            Attr.string("fw.job.code", firing.jobCode()),
            Attr.string("fw.job.instance_id", firing.instanceId()));
    try {
      span.run(
          () -> {
            ContextPlacement.place(span, ctx);
            run(firing, registration, ctx, span);
          });
    } finally {
      span.end();
    }
  }

  private void run(
      ScheduledJobFiring firing, Receivers.JobRegistration registration, Context ctx, Span span) {
    ScheduledJobHandler handler = registration.handler();
    Duration timeout = firing.timeout().orElse(defaultTimeout);
    Report report = new Report(firing, span);
    if (firing.concurrent()) {
      report.complete(invoke(handler, ctx, firing, timeout, report));
      return;
    }
    if (registration.options().concurrentOnly()) {
      // The handler declared it never takes the overlap lock, but this firing asks for exclusion,
      // which only the lock could give. Refuse rather than run it unprotected; the job's
      // definition on the platform should say concurrent=true.
      LOG.error(
          "flowcatalyst: scheduled job {} instance {} was not run: it is registered always-concurrent"
              + " but the platform asked for an exclusive run (concurrent=false); define the job with"
              + " concurrent=true or register the handler without JobOptions.alwaysConcurrent()",
          firing.jobCode(),
          firing.instanceId());
      report.complete(Outcome.refused());
      return;
    }
    Locks registry = locks;
    if (registry == null) {
      // Start-up refuses job handlers without a lock instance; never run unprotected.
      report.complete(Outcome.failure("no lock instance is configured for the overlap lock"));
      return;
    }
    LockKey key = LockKey.service(LOCK_PREFIX + firing.jobCode());
    WithLockResult<Outcome> result;
    try {
      LockStore store = registry.defaultInstance();
      result =
          store.withLock(
              key,
              lockLease,
              Duration.ZERO,
              lease -> {
                firing.fencingToken(lease.fencingToken());
                return invoke(handler, ctx, firing, timeout, report);
              });
    } catch (LockStoreUnavailableException | IllegalStateException e) {
      LOG.error(
          "flowcatalyst: scheduled job {} instance {} did not run: the overlap lock could not be"
              + " taken ({})",
          firing.jobCode(),
          firing.instanceId(),
          e.getClass().getSimpleName());
      report.complete(Outcome.failure("the overlap lock could not be taken; the job did not run"));
      return;
    } catch (InterruptedException e) {
      report.complete(Outcome.failure("interrupted before it ran"));
      return;
    }
    switch (result) {
      case WithLockResult.NotAcquired<Outcome> notAcquired -> {
        LOG.info(
            "flowcatalyst: scheduled job {} instance {} skipped: another run holds its lock",
            firing.jobCode(),
            firing.instanceId());
        report.complete(Outcome.skipped());
      }
      case WithLockResult.Completed<Outcome> completed -> report.complete(completed.value());
      case WithLockResult.Lost<Outcome> lost -> {
        LOG.error(
            "flowcatalyst: scheduled job {} instance {} lost its overlap lock while running; the"
                + " handler was interrupted and the run is reported as failed",
            firing.jobCode(),
            firing.instanceId());
        report.complete(Outcome.failure("the overlap lock was lost while the job ran"));
      }
    }
  }

  /** Runs the handler on its own virtual thread, bounded by the timeout. Never throws. */
  private Outcome invoke(
      ScheduledJobHandler handler,
      Context ctx,
      ScheduledJobFiring firing,
      Duration timeout,
      Report report) {
    // the handler has a thread of its own: the run's span is bound there too
    Span span = report.span;
    FutureTask<JobResult> task = new FutureTask<>(() -> span.call(() -> handler.run(ctx, firing)));
    Thread worker = Thread.ofVirtual().name("fc-job-handler-" + firing.jobCode()).unstarted(task);
    worker.start();
    try {
      JobResult result = task.get(timeout.toNanos(), TimeUnit.NANOSECONDS);
      return switch (result) {
        case JobResult.Success s -> Outcome.success(s.value());
        case JobResult.Failure f -> Outcome.failure(f.message());
        case null -> {
          LOG.error(
              "flowcatalyst: scheduled job {} instance {} handler returned null (correlation {})",
              firing.jobCode(),
              firing.instanceId(),
              firing.correlationId());
          yield Outcome.failure("the handler returned no result");
        }
      };
    } catch (ExecutionException e) {
      Throwable cause = e.getCause();
      ErrorLog.add(LOG.atError(), cause == null ? e : cause)
          .log(
              "flowcatalyst: scheduled job {} instance {} failed (correlation {})",
              firing.jobCode(),
              firing.instanceId(),
              firing.correlationId());
      return Outcome.failure(describe(cause));
    } catch (TimeoutException e) {
      worker.interrupt();
      LOG.error(
          "flowcatalyst: scheduled job {} instance {} did not finish within {} (correlation {});"
              + " interrupted it",
          firing.jobCode(),
          firing.instanceId(),
          timeout,
          firing.correlationId());
      // Report now; keep the lock (the caller's withLock refreshes it) until the handler stops.
      report.complete(Outcome.failure("timed out after " + human(timeout)));
      try {
        worker.join();
      } catch (InterruptedException interrupted) {
        // The lock was lost or the application is stopping: stop waiting.
        worker.interrupt();
      }
      return Outcome.reported();
    } catch (InterruptedException e) {
      // The lock was lost (withLock turns this into Lost) or the application is stopping.
      worker.interrupt();
      return Outcome.failure("interrupted: the application is stopping");
    }
  }

  private static String human(Duration d) {
    return d.toMillisPart() == 0 && d.toNanosPart() % 1_000_000 == 0 && d.getSeconds() > 0
        ? d.getSeconds() + "s"
        : d.toMillis() + "ms";
  }

  private static String describe(@Nullable Throwable t) {
    if (t == null) {
      return "the handler failed";
    }
    String message = t.getMessage();
    return message == null || message.isBlank() ? t.getClass().getSimpleName() : message;
  }

  // ---- outcome and report ------------------------------------------------------------------

  /**
   * How a firing ended.
   *
   * @param status the completion status
   * @param result the result to send, or null
   * @param alreadyReported true when the report was sent before the outcome was known (timeout)
   */
  record Outcome(PlatformClient.Completion status, @Nullable JsonNode result, boolean alreadyReported) {

    static Outcome success(@Nullable Object value) {
      return new Outcome(PlatformClient.Completion.SUCCESS, value == null ? null : sanitise(value), false);
    }

    static Outcome failure(String message) {
      ObjectNode error = Envelopes.JSON.createObjectNode();
      error.put("error", message);
      return new Outcome(PlatformClient.Completion.FAILURE, sanitise(error), false);
    }

    static Outcome skipped() {
      ObjectNode result = Envelopes.JSON.createObjectNode();
      result.put("skipped", true);
      result.put("reason", "lock-held");
      return new Outcome(PlatformClient.Completion.FAILURE, result, false);
    }

    static Outcome refused() {
      ObjectNode result = Envelopes.JSON.createObjectNode();
      result.put("skipped", true);
      result.put("reason", "not-registered-for-exclusive-run");
      return new Outcome(PlatformClient.Completion.FAILURE, result, false);
    }

    static Outcome reported() {
      return new Outcome(PlatformClient.Completion.FAILURE, null, true);
    }
  }

  /**
   * A result as JSON, cut when its JSON is longer than {@link JobResult#MAX_RESULT_CHARS}:
   * {@code {truncated: true, preview: ...}}; {@code {unserialisable: true}} when it cannot be
   * written.
   */
  static JsonNode sanitise(Object value) {
    try {
      JsonNode node = value instanceof JsonNode j ? j : Envelopes.JSON.valueToTree(value);
      String json = Envelopes.JSON.writeValueAsString(node);
      if (json.length() <= JobResult.MAX_RESULT_CHARS) {
        return node;
      }
      ObjectNode cut = Envelopes.JSON.createObjectNode();
      cut.put("truncated", true);
      cut.put("preview", json.substring(0, JobResult.MAX_RESULT_CHARS));
      return cut;
    } catch (RuntimeException | StackOverflowError e) {
      // Jackson errors, a getter that throws, or a self-referencing value.
      ObjectNode bad = Envelopes.JSON.createObjectNode();
      bad.put("unserialisable", true);
      return bad;
    }
  }

  /** Sends at most one completion per firing, and only when the firing tracks completion. */
  private final class Report {
    private final ScheduledJobFiring firing;
    private final Span span;
    private final AtomicBoolean sent = new AtomicBoolean();
    private final AtomicBoolean seen = new AtomicBoolean();

    Report(ScheduledJobFiring firing, Span span) {
      this.firing = firing;
      this.span = span;
    }

    /**
     * Puts the first outcome of the run on its span. A run that failed is an error, in fixed
     * words; one that was skipped because another run holds its lock is an outcome.
     */
    private void record(Outcome outcome) {
      if (outcome.alreadyReported() || !seen.compareAndSet(false, true)) {
        return;
      }
      JsonNode result = outcome.result();
      if (outcome.status() != PlatformClient.Completion.FAILURE) {
        span.set(Attr.string("fw.job.outcome", "success"));
      } else if (result != null && result.path("skipped").asBoolean(false)) {
        span.set(Attr.string("fw.job.outcome", "skipped"));
      } else {
        span.set(Attr.string("fw.job.outcome", "failure"));
        span.failWith("the job failed", null);
      }
    }

    void complete(Outcome outcome) {
      record(outcome);
      if (outcome.alreadyReported() || !firing.tracksCompletion() || !sent.compareAndSet(false, true)) {
        return;
      }
      int attempts = 1 + COMPLETION_RETRIES;
      long delayMs = Math.max(1L, completionRetryDelay.toMillis());
      RuntimeException last = null;
      for (int attempt = 1; attempt <= attempts; attempt++) {
        try {
          platform.completeJobInstance(firing.instanceId(), outcome.status(), outcome.result());
          return;
        } catch (RuntimeException e) {
          last = e;
          if (attempt == attempts) {
            break;
          }
          LOG.warn(
              "flowcatalyst: completion of scheduled job {} instance {} failed (attempt {} of {});"
                  + " retrying in {} ms",
              firing.jobCode(),
              firing.instanceId(),
              attempt,
              attempts,
              delayMs);
          try {
            Thread.sleep(delayMs);
          } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            break;
          }
          delayMs *= 2;
        }
      }
      LOG.error(
          "flowcatalyst: could not report {} for scheduled job {} instance {}: {}",
          outcome.status(),
          firing.jobCode(),
          firing.instanceId(),
          last == null ? "interrupted" : last.getMessage());
    }
  }
}
