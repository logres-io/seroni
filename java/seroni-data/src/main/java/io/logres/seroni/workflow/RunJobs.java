package io.logres.seroni.workflow;

import io.logres.seroni.usecase.DispatchJob;
import java.net.URI;
import java.time.Instant;
import java.util.concurrent.atomic.AtomicReference;
import org.jspecify.annotations.Nullable;

/** Builds the dispatch jobs that bring a run back to the engine. */
final class RunJobs {

  private record Target(String application, URI url) {}

  private final WorkflowSettings settings;
  private final AtomicReference<@Nullable Target> target = new AtomicReference<>();

  RunJobs(WorkflowSettings settings) {
    this.settings = settings;
  }

  void deliverTo(String application, URI url) {
    target.set(new Target(application, url));
  }

  /** The application code the runs are delivered to, or null while there is no target. */
  @Nullable String application() {
    Target t = target.get();
    return t == null ? null : t.application();
  }

  DispatchJob wake(String workflow, String run, long seq, @Nullable Instant at) {
    DispatchJob.Builder b =
        job(workflow, run, WorkflowDelivery.wake(run, seq)).idempotencyKey(run + ":w:" + seq);
    if (at != null) {
      b.scheduledFor(at);
    }
    return b.build();
  }

  DispatchJob deadline(String workflow, String run, Instant at) {
    return job(workflow, run, WorkflowDelivery.deadline(run))
        .scheduledFor(at)
        .idempotencyKey(run + ":dl:" + at.getEpochSecond())
        .build();
  }

  /** {@code at}, or the furthest instant one job may be scheduled for when that is sooner. */
  Instant hopTime(Instant now, Instant at) {
    Instant horizon = now.plus(settings.maxSleepHop());
    return at.isAfter(horizon) ? horizon : at;
  }

  // Intentionally no messageGroup: the platform holds a group whenever a job of it is scheduled for
  // later, which would keep an immediate wake-up behind a sleep or a wait's timeout.
  private DispatchJob.Builder job(String workflow, String run, WorkflowDelivery payload) {
    Target t = target.get();
    if (t == null) {
      throw new IllegalStateException(
          "workflow delivery target not configured; mount WorkflowReceiver or call deliverTo(...)");
    }
    DispatchJob.Builder b =
        DispatchJob.builder(t.application() + ":workflow:" + workflow, t.url())
            .externalId(run)
            .payload(payload.toJson(), "application/json");
    if (settings.dispatchPoolCode() != null) {
      b.dispatchPoolCode(settings.dispatchPoolCode());
    } else if (settings.dispatchPoolId() != null) {
      b.dispatchPoolId(settings.dispatchPoolId());
    }
    return b;
  }
}
