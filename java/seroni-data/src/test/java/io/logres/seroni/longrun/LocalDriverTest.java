package io.logres.seroni.longrun;

import static io.logres.seroni.longrun.Rig.ACME_ANN;
import static io.logres.seroni.longrun.Rig.T0;
import static io.logres.seroni.longrun.Rig.data;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.net.URI;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.Test;

/** The local driver (contract section 6a): the Go build's local_test.go. */
class LocalDriverTest extends Rigs {

  static State stateOf(Rig r, String id) {
    Run run = r.state(id);
    return run == null ? State.QUEUED : run.state();
  }

  @Test
  void theLocalDriverRunsARunToItsEndInThisProcessWithoutThePlatform() throws Exception {
    try (LogCapture logs = LogCapture.start()) {
      // nothing calls deliverTo and nothing delivers by hand: the module's own loop does. A budget of
      // nothing makes every step hand over, so the run takes three jobs.
      Rig r = rig(Rig.Options.defaults().withLocal().env("LONGRUN_DELIVERY_BUDGET", "0s"));
      assertThat(r.runs.deliversLocally()).isTrue();
      String id = r.startExport(ACME_ANN, 3);
      Rig.eventually("the run to succeed", () -> stateOf(r, id) == State.SUCCEEDED);
      Run run = r.read(ACME_ANN, id);
      assertThat(run.steps()).isEqualTo(3);
      assertThat(run.result()).isEqualTo("{\"rows\":300}");
      assertThat(r.pages(id)).isEqualTo(3);
      // the jobs lie in the outbox as in production, addressed to the local target; the driver marks
      // the ones it had acknowledged as the platform's outbox processor marks a row it has sent
      Rig.eventually(
          "the three work jobs to be marked handled",
          () -> {
            try {
              return r.count("SELECT count(*) FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 1") == 3;
            } catch (Exception e) {
              return false;
            }
          });
      List<String> jobs = r.strings("SELECT status || ' ' || payload FROM outbox_messages WHERE type = 'DISPATCH_JOB' ORDER BY id");
      assertThat(jobs).hasSize(4);
      String[] parts = {"\\\"seq\\\":1", "\\\"deadline\\\":true", "\\\"seq\\\":2", "\\\"seq\\\":3"};
      String[] statuses = {"1", "0", "1", "1"};
      for (int i = 0; i < 4; i++) {
        String j = jobs.get(i);
        assertThat(j).as("job " + i).startsWith(statuses[i] + " ").contains(parts[i]);
        assertThat(j).contains("\"code\":\"orders:long-run:orders-export\"").contains("\"targetUrl\":\"" + LongRuns.LOCAL_TARGET + "\"");
      }
      // only the runs' jobs: the use case's event and audit row still wait for a platform
      assertThat(r.count("SELECT count(*) FROM outbox_messages WHERE type <> 'DISPATCH_JOB' AND status <> 0")).isZero();
      // the end event is written as in production, by the local deliveries' principal
      var e = r.endedEvent(id);
      assertThat(data(e).path("state").asString()).isEqualTo("SUCCEEDED");
      assertThat(Rig.principal(e)).isEqualTo(LongRuns.LOCAL_PRINCIPAL);
      assertThat(e.path("correlationId").asString()).isEqualTo(ACME_ANN.correlationId().value());
      assertThat(logs.text()).contains("loop-long-runs-local").contains("long run finished");

      // the timer of the time limit is delivered when the application's clock reaches it, and finds
      // the run finished
      r.clock.advance(Duration.ofMinutes(30));
      Rig.eventually(
          "the timer to be delivered",
          () -> {
            try {
              return r.count("SELECT count(*) FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND status = 0") == 0;
            } catch (Exception ex) {
              return false;
            }
          });
      Run after = r.read(ACME_ANN, id);
      assertThat(after.state()).isEqualTo(State.SUCCEEDED);
      assertThat(after.updatedAt()).isEqualTo(run.updatedAt());
    }
  }

  @Test
  void theLocalDriverRetriesAFailingStepAfterItsBackoff() throws Exception {
    Rig r = rig(Rig.Options.defaults().withLocal());
    AtomicBoolean failed = new AtomicBoolean();
    r.onStep(
        s -> {
          if (s.number() == 1 && failed.compareAndSet(false, true)) {
            throw new java.io.IOException("the page could not be read");
          }
        });
    String id = r.startExport(ACME_ANN, 3);
    Rig.eventually("the failed attempt to be recorded", () -> r.state(id) != null && r.state(id).stepFailures() == 1);
    Run waiting = r.read(ACME_ANN, id);
    assertThat(waiting.state()).isEqualTo(State.RUNNING);
    assertThat(waiting.steps()).isEqualTo(1);
    assertThat(waiting.nextAttemptAt()).isEqualTo(T0.plusSeconds(5));
    // the retry is a job scheduled for five seconds later by the application's clock: while the
    // clock stands, the polls deliver nothing
    Thread.sleep(3 * LongRuns.LOCAL_POLL_INTERVAL.toMillis());
    Run still = r.read(ACME_ANN, id);
    assertThat(still.steps()).isEqualTo(1);
    assertThat(still.state()).isEqualTo(State.RUNNING);
    r.clock.advance(Duration.ofSeconds(5));
    Rig.eventually("the run to succeed after the retry", () -> stateOf(r, id) == State.SUCCEEDED);
    Run run = r.read(ACME_ANN, id);
    assertThat(run.steps()).isEqualTo(3);
    assertThat(run.stepFailures()).isZero();
    assertThat(r.pages(id)).isEqualTo(3);
  }

  @Test
  void theLocalDriverHonoursCancelAndTheTimeLimit() throws Exception {
    Rig r = rig(Rig.Options.defaults().withLocal());

    // cancel: the second step waits until the test has asked for the cancel; it then commits, and
    // the worker sees the mark before the third
    CountDownLatch entered = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    AtomicBoolean once = new AtomicBoolean();
    r.onStep(
        s -> {
          if (s.number() == 1 && once.compareAndSet(false, true)) {
            entered.countDown();
            release.await(20, TimeUnit.SECONDS);
          }
        });
    String cancelled = r.startExport(ACME_ANN, 5);
    assertThat(entered.await(20, TimeUnit.SECONDS)).as("the second step started").isTrue();
    RunView view = LongRunTest.ok(r.runs.cancel(ACME_ANN, cancelled));
    assertThat(view.cancelRequested()).isTrue();
    assertThat(view.state()).isEqualTo(State.RUNNING);
    release.countDown();
    Rig.eventually("the run to be cancelled", () -> stateOf(r, cancelled) == State.CANCELLED);
    assertThat(r.read(ACME_ANN, cancelled).steps()).isEqualTo(2);
    assertThat(r.pages(cancelled)).isEqualTo(2);

    // the time limit: a run whose step keeps failing waits for a retry; at the limit its timer,
    // delivered by the local driver like any job, ends it
    r.onStep(
        s -> {
          throw new java.io.IOException("the page could not be read");
        });
    String late = r.startExport(ACME_ANN, 3);
    Rig.eventually("the failed attempt to be recorded", () -> r.state(late) != null && r.state(late).stepFailures() == 1);
    r.clock.advance(Duration.ofMinutes(31));
    Rig.eventually("the run to be stopped at its time limit", () -> stateOf(r, late) == State.FAILED);
    Run run = r.read(ACME_ANN, late);
    assertThat(run.errorCode()).isEqualTo(LongRuns.CODE_TIMED_OUT);
    assertThat(run.steps()).isZero();
    assertThat(data(r.endedEvent(late)).path("errorCode").asString()).isEqualTo(LongRuns.CODE_TIMED_OUT);
  }

  @Test
  void theLocalDriverIsRefusedOutsideLocalAndTestAndBesideAnotherDeliverer() throws Exception {
    // any environment but local and test: start-up fails, and no loop of the driver exists
    for (String env : List.of("production", "staging")) {
      String problems = String.join("\n", refused(Rig.Options.defaults().withLocal().withBare().env("APP_ENV", env)));
      assertThat(problems)
          .as(env)
          .contains("localDelivery()")
          .contains("allowed only when APP_ENV is local or test (it is '" + env + "')");
    }
    // the same module without the option starts there
    Rig prod = rig(Rig.Options.defaults().withBare().env("APP_ENV", "production"));
    assertThat(prod.runs.deliversLocally()).isFalse();
    assertThat(prod.healthChecks()).noneMatch(name -> name.contains(LongRuns.LOCAL_LOOP_NAME));
    // local is allowed as test is
    Rig local = rig(Rig.Options.defaults().withLocal().withBare().env("APP_ENV", "local"));
    assertThat(local.healthChecks()).contains("background:" + LongRuns.LOCAL_LOOP_NAME);
    // a run has one deliverer: the platform's receiver cannot be told to deliver a local module's jobs
    assertThatThrownBy(() -> local.runs.deliverTo("orders", URI.create(Rig.TARGET)))
        .isInstanceOf(IllegalStateException.class)
        .hasMessageContaining("localDelivery()");
  }
}
