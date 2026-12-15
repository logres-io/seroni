package io.logres.seroni.usecase;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.MetricsSnapshot;
import java.time.Instant;
import java.time.InstantSource;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Verifies {@link Decision#noChange()} and {@link UseCaseResult.Unchanged} without touching the DB. */
class NoChangeTest {

  record Cmd(String name) {}

  record Ev(EventMetadata metadata) implements DomainEvent {}

  @Test
  void noChangeRecordsUnchangedOutcomeWithoutWritingAnything() {
    Metrics metrics = Metrics.memory(100, MonotonicClock.system());
    // Passing null Database proves no DB connection or transaction is ever opened on NoChange.
    Sink unusedSink =
        new Sink() {
          @Override
          public void writeEvents(Tx tx, Context context, List<DomainEvent> events) {
            throw new AssertionError("writeEvents must not be called");
          }

          @Override
          public void writeDispatchJobs(Tx tx, Context context, List<DispatchJob> jobs) {
            throw new AssertionError("writeDispatchJobs must not be called");
          }

          @Override
          public void writeAudit(Tx tx, AuditEntry entry) {
            throw new AssertionError("writeAudit must not be called");
          }
        };

    @SuppressWarnings("NullAway")
    UseCases runner =
        new UseCases(
            null,
            unusedSink,
            InstantSource.fixed(Instant.parse("2026-12-01T12:00:00Z")),
            d -> {},
            metrics,
            MonotonicClock.system());

    UseCase<Cmd, Ev> uc =
        UseCase.named("update-thing", Cmd.class, Ev.class)
            .authorize(Authorize.PUBLIC)
            .execute(
                (ctx, cmd) ->
                    cmd.name().equals("not-due")
                        ? Decision.noChange("not due yet")
                        : Decision.noChange());

    Context cx = Context.of(new ClientId("acme"));
    UseCaseResult<Ev> r1 = runner.run(uc, cx, new Cmd("same"));
    assertThat(r1).isInstanceOf(UseCaseResult.Unchanged.class);
    assertThat(((UseCaseResult.Unchanged<Ev>) r1).reason()).isNull();

    UseCaseResult<Ev> r2 = runner.run(uc, cx, new Cmd("not-due"));
    assertThat(r2).isInstanceOf(UseCaseResult.Unchanged.class);
    assertThat(((UseCaseResult.Unchanged<Ev>) r2).reason()).isEqualTo("not due yet");

    MetricsSnapshot snapshot = metrics.snapshot();
    Map<String, Double> runs = new LinkedHashMap<>();
    for (var f : snapshot.families()) {
      if (f.name().equals("fw_usecase_runs_total")) {
        for (var sample : f.samples()) {
          runs.put(String.join("/", sample.labelValues()), sample.value());
        }
      }
    }
    assertThat(runs).containsExactly(Map.entry("update-thing/no_change", 2.0));
  }
}
