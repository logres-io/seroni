package io.logres.seroni.longrun;

import static io.logres.seroni.longrun.Rig.ACME_ANN;
import static io.logres.seroni.longrun.Rig.ACME_BOB;
import static io.logres.seroni.longrun.Rig.CANCEL_ALL;
import static io.logres.seroni.longrun.Rig.GLOBEX_AL;
import static io.logres.seroni.longrun.Rig.ORDERS_EXPORT;
import static io.logres.seroni.longrun.Rig.ORDERS_REPORT;
import static io.logres.seroni.longrun.Rig.READ_ALL;
import static io.logres.seroni.longrun.Rig.T0;
import static io.logres.seroni.longrun.Rig.cx;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.context.PrincipalId;
import io.logres.seroni.http.Outcome;
import io.logres.seroni.http.TestResponse;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.http.openapi.OpenApiDocument;
import io.logres.seroni.objectstore.SignedRequest;
import io.logres.seroni.objectstore.SignedUrlCheck;
import io.logres.seroni.push.Rule;
import io.logres.seroni.usecase.UseCaseError;
import io.logres.seroni.usecase.UseCaseResult;
import java.net.URI;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/** The module end to end against PostgreSQL: the Go build's longrun_test.go. */
class LongRunTest extends Rigs {

  static final Context SVC = Context.ofService(new ClientId("acme"), new PrincipalId("svc_orders"));

  static <T> T ok(Outcome<T> outcome) {
    assertThat(outcome).isInstanceOf(Outcome.Ok.class);
    return ((Outcome.Ok<T>) outcome).value();
  }

  static int status(Outcome<?> outcome) {
    return switch (outcome) {
      case Outcome.Ok<?> o -> 200;
      case Outcome.Failed<?> f -> f.error().httpStatus();
    };
  }

  // ---- starting -----------------------------------------------------------------------------------

  @Test
  void aRunStartedByAUseCaseIsARecordAndTwoJobsAndRunsToItsResult() throws Exception {
    try (LogCapture logs = LogCapture.start()) {
      Rig r = rig();
      String id = r.startExport(ACME_ANN, 3);
      assertThat(id).startsWith("run_");
      Run run = r.read(ACME_ANN, id);
      assertThat(run.state()).isEqualTo(State.QUEUED);
      assertThat(run.kind()).isEqualTo("orders-export");
      assertThat(run.startedBy()).isEqualTo("usr_ann");
      assertThat(run.client().value()).isEqualTo("acme");
      assertThat(run.createdAt()).isEqualTo(T0);
      assertThat(run.deadlineAt()).isEqualTo(T0.plus(Duration.ofMinutes(30)));
      assertThat(run.params()).isEqualTo("{\"pages\":3}");
      // the work job, in the run's message group, and the timer of the time limit, in none
      List<LongRunTestPlatform.Job> jobs = r.jobs();
      assertThat(jobs).hasSize(2);
      LongRunTestPlatform.Job work = jobs.get(0);
      LongRunTestPlatform.Job timer = jobs.get(1);
      assertThat(work.code()).isEqualTo("orders:long-run:orders-export");
      assertThat(work.targetUrl()).isEqualTo(Rig.TARGET);
      assertThat(work.delivery()).isEqualTo(Delivery.work(id, 1));
      assertThat(work.messageGroup()).isEqualTo(id);
      assertThat(work.scheduledFor()).isNull();
      assertThat(work.client().value()).isEqualTo("acme");
      assertThat(timer.delivery()).isEqualTo(Delivery.deadline(id));
      assertThat(timer.messageGroup()).isNull();
      assertThat(timer.scheduledFor()).isEqualTo(run.deadlineAt());
      // the use case's audit row names the run
      assertThat(
              r.count(
                  "SELECT count(*) FROM outbox_messages WHERE type = 'AUDIT_LOG' AND payload::jsonb->>'entityType' = 'LongRun' AND payload::jsonb->>'entityId' = ?",
                  id))
          .isEqualTo(1);

      assertThat(r.deliverAll()).isEqualTo(1);
      run = r.read(ACME_ANN, id);
      assertThat(run.state()).isEqualTo(State.SUCCEEDED);
      assertThat(run.steps()).isEqualTo(3);
      assertThat(run.result()).isEqualTo("{\"rows\":300}");
      assertThat(run.startedAt()).isNotNull();
      assertThat(run.finishedAt()).isNotNull();
      assertThat(run.done()).isEqualTo(3);
      assertThat(run.total()).isEqualTo(3);
      assertThat(r.pages(id)).isEqualTo(3);
      assertThat(logs.text()).contains("long run finished").contains("state=SUCCEEDED");
    }
  }

  @Test
  void aUseCaseThatFailsLeavesNoRunAndNoJob() throws Exception {
    Rig r = rig();
    assertThat(r.tryExport(ACME_ANN, 0)).isInstanceOf(UseCaseResult.Failed.class);
    r.startExport(ACME_ANN, 1);
    r.startExport(ACME_ANN, 1);
    // the kind allows two at once: the third start fails the use case, and nothing of it is written
    UseCaseResult<?> third = r.tryExport(ACME_ANN, 1);
    assertThat(third).isInstanceOf(UseCaseResult.Failed.class);
    UseCaseError error = ((UseCaseResult.Failed<?>) third).error();
    assertThat(error.code()).isEqualTo(LongRuns.CODE_LIMIT);
    assertThat(error.httpStatus()).isEqualTo(409);
    assertThat(error.details()).containsEntry("limit", "2").containsEntry("kind", "orders-export");
    assertThat(error.message()).isEqualTo("Too many of these are already in progress. Wait for one to finish, or cancel one.");
    assertThat(r.count("SELECT count(*) FROM fw_long_runs")).isEqualTo(2);
    assertThat(r.jobs()).hasSize(4);
    // the limit is per client
    r.startExport(GLOBEX_AL, 1);
    // and counts the runs that have not ended
    r.deliverAll();
    r.startExport(ACME_ANN, 1);
  }

  @Test
  void startFailsWithoutAStepFunctionOrAnEndpointAndForLargeParameters() throws Exception {
    Rig r = rig(Rig.Options.defaults().withoutEndpoint());
    assertThatThrownBy(() -> r.runs.start(ACME_ANN, ORDERS_EXPORT, new Rig.ExportParams(1)))
        .isInstanceOf(IllegalStateException.class)
        .hasMessageContaining("LongRunReceiverModule");
    assertThatThrownBy(() -> r.runs.deliverTo("orders", URI.create("/fc/dispatch/long-runs")))
        .isInstanceOf(IllegalArgumentException.class);
    assertThatThrownBy(() -> r.runs.deliverTo("Orders", URI.create(Rig.TARGET))).isInstanceOf(IllegalArgumentException.class);
    r.runs.deliverTo("orders", URI.create(Rig.TARGET));
    Kind<Rig.ExportParams, Rig.ExportCheckpoint, Rig.ExportResult> other =
        Kind.of("not-handled", Rig.ExportParams.class, Rig.ExportCheckpoint.class, Rig.ExportResult.class);
    assertThatThrownBy(() -> r.runs.start(ACME_ANN, other, new Rig.ExportParams(1)))
        .isInstanceOf(IllegalStateException.class)
        .hasMessageContaining("LongRuns.handle");
    Starting large = r.runs.start(ACME_ANN, ORDERS_REPORT, Rig.ReportParams.titled("t".repeat(70_000)));
    assertThat(large).isInstanceOf(Starting.Refused.class);
    UseCaseError error = ((Starting.Refused) large).error();
    assertThat(error.code()).isEqualTo(LongRuns.CODE_PARAMS_TOO_LARGE);
    assertThat(error.httpStatus()).isEqualTo(400);
  }

  // ---- steps, the budget and the hand-over ---------------------------------------------------------

  @Test
  void aDeliveryHandsOverWhenItsBudgetIsSpentAndASupersededJobDoesNothing() throws Exception {
    // a step takes 4s and the budget is 10s: a delivery takes three steps, then hands over
    Rig r = rig(Rig.Options.defaults().stepTakes(Duration.ofSeconds(4)));
    String id = r.startExport(ACME_ANN, 7);
    LongRunTestPlatform.Job first = r.jobs().get(0);
    r.platform().deliver(first);
    Run run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.RUNNING);
    assertThat(run.steps()).isEqualTo(3);
    assertThat(run.done()).isEqualTo(3);
    assertThat(run.total()).isEqualTo(7);
    List<LongRunTestPlatform.Job> jobs = r.jobs();
    assertThat(jobs).hasSize(2);
    assertThat(jobs.get(1).delivery()).isEqualTo(Delivery.work(id, 2));
    assertThat(jobs.get(1).messageGroup()).isEqualTo(id);
    // the platform delivers the first job again (its answer was lost): it was superseded
    assertThat(r.runs.deliver(SVC, first.delivery())).isEqualTo(Disposition.ack());
    assertThat(r.read(ACME_ANN, id).steps()).isEqualTo(3);
    assertThat(r.pages(id)).isEqualTo(3);
    // the follow-up jobs finish it: 3 + 3 + 1 steps
    assertThat(r.runs.deliver(SVC, Delivery.work(id, 2))).isEqualTo(Disposition.ack());
    Run mid = r.read(ACME_ANN, id);
    assertThat(mid.state()).isEqualTo(State.RUNNING);
    assertThat(mid.steps()).isEqualTo(6);
    r.runs.deliver(SVC, Delivery.work(id, 3));
    run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.SUCCEEDED);
    assertThat(run.steps()).isEqualTo(7);
    assertThat(r.pages(id)).isEqualTo(7);
    assertThat(run.result()).isEqualTo("{\"rows\":700}");
    // every job delivered once more changes nothing
    for (int seq = 1; seq <= 3; seq++) {
      r.runs.deliver(SVC, Delivery.work(id, seq));
    }
    Run after = r.read(ACME_ANN, id);
    assertThat(after.steps()).isEqualTo(7);
    assertThat(after.updatedAt()).isEqualTo(run.updatedAt());
  }

  @Test
  void aDeliveryThatDiesInAStepIsRepeatedFromTheCheckpointAndTwoDeliveriesExcludeEachOther() throws Exception {
    Rig r = rig();
    String id = r.startExport(ACME_ANN, 5);
    CountDownLatch entered = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    AtomicBoolean first = new AtomicBoolean(true);
    r.onStep(
        s -> {
          if (s.number() == 2 && first.compareAndSet(true, false)) {
            entered.countDown();
            release.await(); // the process hangs in its third step
          }
        });
    LongRunTestPlatform.Job job = r.jobs().get(0);
    Context cx = r.platform().context(job);
    CompletableFuture<Disposition> hung =
        CompletableFuture.supplyAsync(
            () -> {
              try {
                return r.runs.deliver(cx, job.delivery());
              } catch (Exception e) {
                throw new RuntimeException(e);
              }
            });
    assertThat(entered.await(20, TimeUnit.SECONDS)).isTrue();
    // two steps are committed; the third is open
    Run open = r.read(ACME_ANN, id);
    assertThat(open.state()).isEqualTo(State.RUNNING);
    assertThat(open.steps()).isEqualTo(2);
    // the platform delivers the same job again while the first delivery holds the run: deferred
    assertThat(r.runs.deliver(cx, job.delivery())).isEqualTo(new Disposition.Retry(Duration.ofSeconds(2)));
    // the process dies: its connection goes, and with it the open step and the run's lock
    assertThat(
            r.count(
                "SELECT count(*) FROM (SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted"
                    + " AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) t"))
        .isEqualTo(1);
    // nothing acknowledged the job, so the platform delivers it again: the run goes on from its checkpoint
    Disposition out = null;
    for (int i = 0; i < 500; i++) { // the server drops the dead connection's lock within moments
      out = r.runs.deliver(cx, job.delivery());
      if (out instanceof Disposition.Ack) {
        break;
      }
      Thread.sleep(20);
    }
    assertThat(out).isEqualTo(Disposition.ack());
    Run run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.SUCCEEDED);
    assertThat(run.steps()).isEqualTo(5);
    assertThat(run.stepFailures()).isZero();
    assertThat(run.result()).isEqualTo("{\"rows\":500}");
    // each page was written once: the open step's page went with its transaction
    assertThat(r.pages(id)).isEqualTo(5);
    // the hung process, if it ever wakes, changes nothing
    release.countDown();
    try {
      hung.get(20, TimeUnit.SECONDS);
    } catch (Exception e) {
      // the hung delivery's connection is gone: it may end with an error
    }
    Run after = r.read(ACME_ANN, id);
    assertThat(after.state()).isEqualTo(State.SUCCEEDED);
    assertThat(after.steps()).isEqualTo(5);
    assertThat(r.pages(id)).isEqualTo(5);
  }

  // ---- failure --------------------------------------------------------------------------------------

  @Test
  void aFailedStepIsTriedAgainAfterABackoffAndGoesOn() throws Exception {
    try (LogCapture logs = LogCapture.start()) {
      Rig r = rig();
      String id = r.startExport(ACME_ANN, 3);
      AtomicInteger failures = new AtomicInteger();
      r.onStep(
          s -> {
            if (s.number() == 1 && failures.get() < 2) {
              if (failures.incrementAndGet() == 2) {
                throw new IllegalStateException("the second attempt throws an unchecked exception");
              }
              throw new java.io.IOException("the warehouse did not answer for customer 42");
            }
          });
      assertThat(r.deliverAll()).isEqualTo(1);
      Run run = r.read(ACME_ANN, id);
      assertThat(run.state()).isEqualTo(State.RUNNING);
      assertThat(run.steps()).isEqualTo(1);
      assertThat(run.stepFailures()).isEqualTo(1);
      assertThat(run.nextAttemptAt()).isEqualTo(T0.plusSeconds(5));
      // the failed step's page is not written; the retry is a job of its own, held until its time
      assertThat(r.pages(id)).isEqualTo(1);
      List<LongRunTestPlatform.Job> jobs = r.jobs();
      LongRunTestPlatform.Job retry = jobs.get(jobs.size() - 1);
      assertThat(retry.delivery()).isEqualTo(Delivery.work(id, 2));
      assertThat(retry.scheduledFor()).isEqualTo(T0.plusSeconds(5));
      assertThat(r.deliverAll()).as("a job delivered before its time").isZero();
      // delivered early all the same, it is put off until its time
      assertThat(r.platform().deliver(retry)).isEqualTo(new Disposition.Retry(Duration.ofSeconds(5)));
      // the reader sees that a retry is waiting, and never the error's text
      RunView v = ok(r.runs.view(ACME_ANN, id));
      assertThat(v.stepFailures()).isEqualTo(1);
      assertThat(v.nextAttemptAt()).isNotNull();
      assertThat(v.error()).isNull();
      r.clock.advance(Duration.ofSeconds(5));
      r.deliverAll(); // the second attempt throws: twice the wait
      run = r.read(ACME_ANN, id);
      assertThat(run.stepFailures()).isEqualTo(2);
      assertThat(run.nextAttemptAt()).isEqualTo(T0.plusSeconds(15));
      assertThat(run.steps()).isEqualTo(1);
      r.clock.advance(Duration.ofSeconds(10));
      r.deliverAll(); // the third attempt works, and the run goes on to its end
      run = r.read(ACME_ANN, id);
      assertThat(run.state()).isEqualTo(State.SUCCEEDED);
      assertThat(run.steps()).isEqualTo(3);
      assertThat(run.stepFailures()).isZero();
      assertThat(run.nextAttemptAt()).isNull();
      assertThat(r.pages(id)).isEqualTo(3);
      assertThat(logs.text()).contains("a step failed and is tried again").contains("the second attempt throws");
    }
  }

  @Test
  void aStepThatKeepsFailingFailsTheRunAndTheReaderNeverSeesTheErrorText() throws Exception {
    Rig r = rig();
    String id = r.startExport(ACME_ANN, 3);
    r.onStep(
        s -> {
          if (s.number() == 1) {
            throw new java.io.IOException("the warehouse did not answer for customer 42");
          }
        });
    for (int i = 0; i < 3; i++) { // the kind allows three attempts
      r.deliverAll();
      r.clock.advance(Duration.ofMinutes(1));
    }
    Run run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.FAILED);
    assertThat(run.errorCode()).isEqualTo(LongRuns.CODE_STEP_FAILED);
    assertThat(run.steps()).isEqualTo(1);
    assertThat(run.finishedAt()).isNotNull();
    assertThat(run.errorMessage()).doesNotContain("customer 42");
    RunView v = ok(r.runs.view(ACME_ANN, id));
    assertThat(v.error()).isNotNull();
    assertThat(v.error().code()).isEqualTo("STEP_FAILED");
    assertThat(v.result()).isNull();
    // the jobs left over are acknowledged and do nothing
    r.clock.advance(Duration.ofHours(1));
    r.deliverAll();
    Run after = r.read(ACME_ANN, id);
    assertThat(after.state()).isEqualTo(State.FAILED);
    assertThat(after.updatedAt()).isEqualTo(run.updatedAt());
    assertThat(r.jobs()).isEmpty();
  }

  @Test
  void aStepFailsTheRunForGoodWithItsOwnCodeAndABadOutcomeIsAProgrammingError() throws Exception {
    Rig r = rig();
    String id = r.startReport(ACME_ANN, new Rig.ReportParams("empty", true, false));
    r.deliverAll();
    Run run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.FAILED);
    assertThat(run.errorCode()).isEqualTo("REPORT_EMPTY");
    assertThat(run.errorMessage()).isEqualTo("There are no orders to report on.");
    assertThat(run.steps()).isEqualTo(1);

    // a checkpoint over longrun.max-checkpoint-bytes fails the run at once, without a retry
    Rig small = rig(Rig.Options.defaults().env("LONGRUN_MAX_CHECKPOINT_BYTES", "1024"));
    String huge = small.startReport(ACME_ANN, new Rig.ReportParams("huge", false, true));
    small.deliverAll();
    run = small.read(ACME_ANN, huge);
    assertThat(run.state()).isEqualTo(State.FAILED);
    assertThat(run.errorCode()).isEqualTo(LongRuns.CODE_CHECKPOINT_TOO_LARGE);
    assertThat(run.steps()).isZero();

    // a code that is not UPPER_SNAKE is a programming error in the step: an attempt that failed
    Rig bad =
        rig(
            Rig.Options.defaults()
                .kinds(
                    (runs, stores) -> {
                      runs.handle(ORDERS_EXPORT, (cx, s) -> s.fail("not a code", "x"));
                      runs.handle(ORDERS_REPORT, Rig.reportStep(stores));
                    }));
    String failing = bad.startExport(ACME_ANN, 1);
    bad.deliverAll();
    run = bad.read(ACME_ANN, failing);
    assertThat(run.state()).isEqualTo(State.RUNNING);
    assertThat(run.stepFailures()).isEqualTo(1);
  }

  // ---- cancel ---------------------------------------------------------------------------------------

  @Test
  void cancelMarksTheRunAndTheWorkerStopsAtItsNextStep() throws Exception {
    // the budget is 0: every delivery takes one step and hands over
    Rig r = rig(Rig.Options.defaults().env("LONGRUN_DELIVERY_BUDGET", "0s"));
    String id = r.startExport(ACME_ANN, 5);
    r.platform().deliver(r.jobs().get(0));
    RunView v = ok(r.runs.cancel(ACME_ANN, id));
    assertThat(v.state()).isEqualTo(State.RUNNING);
    assertThat(v.cancelRequested()).isTrue();
    assertThat(v.steps()).isEqualTo(1);
    // asking again changes nothing
    RunView again = ok(r.runs.cancel(ACME_ANN, id));
    assertThat(again.updatedAt()).isEqualTo(v.updatedAt());
    r.clock.advance(Duration.ofSeconds(1));
    r.deliverAll();
    Run run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.CANCELLED);
    assertThat(run.steps()).isEqualTo(1);
    assertThat(r.pages(id)).isEqualTo(1);
    assertThat(run.errorCode()).isNull();
    assertThat(run.finishedAt()).isEqualTo(T0.plusSeconds(1));
    // a job for a cancelled run is acknowledged and does nothing, and so is its timer
    r.clock.advance(Duration.ofHours(1));
    assertThat(r.deliverAll()).as("the timer").isEqualTo(1);
    Run after = r.read(ACME_ANN, id);
    assertThat(after.state()).isEqualTo(State.CANCELLED);
    assertThat(after.updatedAt()).isEqualTo(run.updatedAt());
    // a cancel of a run that has ended answers it as it is
    assertThat(ok(r.runs.cancel(ACME_ANN, id)).state()).isEqualTo(State.CANCELLED);

    // a queued run is cancelled when its first job arrives, without a step
    String queued = r.startExport(ACME_ANN, 5);
    RunView q = ok(r.runs.cancel(ACME_ANN, queued));
    assertThat(q.state()).isEqualTo(State.QUEUED);
    assertThat(q.cancelRequested()).isTrue();
    r.deliverAll();
    Run cancelled = r.read(ACME_ANN, queued);
    assertThat(cancelled.state()).isEqualTo(State.CANCELLED);
    assertThat(cancelled.steps()).isZero();
    assertThat(cancelled.startedAt()).isNull();
  }

  // ---- the time limit -------------------------------------------------------------------------------

  @Test
  void aRunStillUnfinishedAtItsTimeLimitIsFailedByItsTimer() throws Exception {
    Rig r = rig(Rig.Options.defaults().env("LONGRUN_DELIVERY_BUDGET", "0s"));
    String id = r.startExport(ACME_ANN, 5);
    List<LongRunTestPlatform.Job> jobs = r.jobs();
    LongRunTestPlatform.Job work = jobs.get(0);
    LongRunTestPlatform.Job timer = jobs.get(1);
    r.platform().deliver(work);
    // the timer delivered before its time is put off (at most five minutes at once)
    assertThat(r.platform().deliver(timer)).isEqualTo(new Disposition.Retry(Duration.ofMinutes(5)));
    // nothing delivers the follow-up job; at the time limit the timer ends the run
    r.clock.advance(Duration.ofMinutes(30));
    assertThat(r.platform().deliver(timer)).isEqualTo(Disposition.ack());
    Run run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.FAILED);
    assertThat(run.errorCode()).isEqualTo(LongRuns.CODE_TIMED_OUT);
    assertThat(run.steps()).isEqualTo(1);
    assertThat(run.errorMessage()).isEqualTo("This took longer than it is allowed to and was stopped.");
    // and the follow-up job, arriving late, does nothing
    r.deliverAll();
    assertThat(r.read(ACME_ANN, id).updatedAt()).isEqualTo(run.updatedAt());

    // the worker itself fails a run whose next step would start after the limit
    String late = r.startExport(ACME_ANN, 5);
    r.clock.advance(Duration.ofMinutes(31));
    for (LongRunTestPlatform.Job j : r.jobs()) {
      if (j.delivery().run().equals(late) && !j.delivery().deadline()) {
        r.platform().deliver(j);
      }
    }
    Run lateRun = r.read(ACME_ANN, late);
    assertThat(lateRun.state()).isEqualTo(State.FAILED);
    assertThat(lateRun.errorCode()).isEqualTo(LongRuns.CODE_TIMED_OUT);
    assertThat(lateRun.steps()).isZero();
  }

  // ---- who may read and cancel ----------------------------------------------------------------------

  @Test
  void aRunIsReadByItsStarterOrWithThePermissionAndNeverByAnotherClient() throws Exception {
    Rig r = rig();
    String id = r.startExport(ACME_ANN, 2);
    assertThat(r.runs.read(GLOBEX_AL, id)).isEmpty();
    Map<String, Context> others =
        Map.of(
            "another client", GLOBEX_AL,
            "another client with the permission", cx("globex", "usr_al", READ_ALL, CANCEL_ALL),
            "another principal", ACME_BOB,
            "the same principal id elsewhere", cx("globex", "usr_ann"),
            "no principal", cx("acme", ""));
    others.forEach(
        (name, cx) -> {
          try {
            assertThat(status(r.runs.view(cx, id))).as(name + ": view").isEqualTo(404);
            assertThat(status(r.runs.cancel(cx, id))).as(name + ": cancel").isEqualTo(404);
          } catch (Exception e) {
            throw new AssertionError(name, e);
          }
        });
    assertThat(r.count("SELECT count(*) FROM fw_long_runs WHERE cancel_requested_at IS NOT NULL")).isZero();
    Context reader = cx("acme", "usr_bob", READ_ALL);
    assertThat(ok(r.runs.view(reader, id)).id()).isEqualTo(id);
    assertThat(ok(r.runs.view(reader, id)).canCancel()).isFalse();
    // canCancel is the reader's: the starter and a holder of the cancel-all permission, while the run
    // is active and carries no mark (section 12.1)
    assertThat(ok(r.runs.view(ACME_ANN, id)).canCancel()).isTrue();
    assertThat(ok(r.runs.view(cx("acme", "usr_bob", READ_ALL, CANCEL_ALL), id)).canCancel()).isTrue();
    // reading is not cancelling
    assertThat(status(r.runs.cancel(reader, id))).isEqualTo(403);
    RunView cancelled = ok(r.runs.cancel(cx("acme", "usr_bob", READ_ALL, CANCEL_ALL), id));
    assertThat(cancelled.cancelRequested()).isTrue();
    assertThat(cancelled.canCancel()).isFalse();
    assertThat(ok(r.runs.view(ACME_ANN, id)).canCancel()).as("a marked run cannot be cancelled again").isFalse();
    // a wildcard permission is a permission
    assertThat(status(r.runs.view(cx("acme", "usr_bob", "orders:admin:*:*"), id))).isEqualTo(200);
    // the delivery of a job that names another client's run finds nothing and is acknowledged
    Context globexSvc = Context.ofService(new ClientId("globex"), new PrincipalId("svc_orders"));
    assertThat(r.runs.deliver(globexSvc, Delivery.work(id, 1))).isEqualTo(Disposition.ack());
    assertThat(r.read(ACME_ANN, id).state()).isEqualTo(State.QUEUED);
  }

  @Test
  void theListIsTheCallersOwnOrEveryRunWithThePermission() throws Exception {
    Rig r = rig();
    // start alone writes nothing: its step must be in a plan that commits
    assertThat(r.runs.start(ACME_ANN, ORDERS_EXPORT, new Rig.ExportParams(1))).isInstanceOf(Starting.Started.class);
    assertThat(r.count("SELECT count(*) FROM fw_long_runs")).isZero();
    // the limit of a kind is the client's, whoever starts the run
    String a1 = r.startExport(ACME_ANN, 1);
    String b1 = r.startExport(ACME_BOB, 1);
    String g1 = r.startExport(GLOBEX_AL, 1);
    String a2 = r.startReport(ACME_ANN, Rig.ReportParams.titled("t"));
    String a3 = r.startReport(ACME_ANN, Rig.ReportParams.titled("t"));
    RunPage page = ok(r.runs.list(ACME_ANN, ListOptions.DEFAULT));
    assertThat(ids(page)).containsExactly(a3, a2, a1);
    assertThat(page.nextCursor()).isNull();
    // pages of two, newest first
    RunPage first = ok(r.runs.list(ACME_ANN, ListOptions.DEFAULT.withLimit(2)));
    assertThat(ids(first)).containsExactly(a3, a2);
    assertThat(first.nextCursor()).isEqualTo(a2);
    RunPage second = ok(r.runs.list(ACME_ANN, ListOptions.DEFAULT.withLimit(2).withAfter(a2)));
    assertThat(ids(second)).containsExactly(a1);
    assertThat(second.nextCursor()).isNull();
    assertThat(ids(ok(r.runs.list(ACME_ANN, ListOptions.DEFAULT.withKind("orders-export"))))).containsExactly(a1);
    r.deliverAll();
    assertThat(ok(r.runs.list(ACME_ANN, ListOptions.DEFAULT.withState(State.SUCCEEDED))).items()).hasSize(3);
    assertThat(status(r.runs.list(ACME_ANN, ListOptions.DEFAULT.withAll()))).isEqualTo(403);
    List<String> all = ids(ok(r.runs.list(cx("acme", "usr_bob", READ_ALL), ListOptions.DEFAULT.withAll())));
    assertThat(all).hasSize(4).contains(b1).doesNotContain(g1);
    assertThat(ok(r.runs.list(cx("acme", ""), ListOptions.DEFAULT)).items()).isEmpty();
  }

  static List<String> ids(RunPage page) {
    List<String> out = new ArrayList<>();
    page.items().forEach(v -> out.add(v.id()));
    return out;
  }

  // ---- the routes -----------------------------------------------------------------------------------

  @Test
  void theRoutesAnswer202WithTheLocationAndTheRunAndRefuseOthers() throws Exception {
    Rig r = rig(Rig.Options.defaults().withPushes());
    TestResponse a = r.call("POST", "/api/orders/exports?pages=2", "acme usr_ann");
    assertThat(a.status()).as(a.body()).isEqualTo(202);
    String id = a.tree().path("id").asString();
    assertThat(a.header("Location")).isEqualTo("/api/long-runs/" + id);
    assertThat(a.tree().path("state").asString()).isEqualTo("QUEUED");
    assertThat(a.tree().path("topic").asString()).isEqualTo("orders:long-run:usr_ann:" + id);
    assertThat(a.tree().has("params")).isFalse();
    r.deliverAll();
    a = r.call("GET", "/api/long-runs/" + id, "acme usr_ann");
    assertThat(a.status()).isEqualTo(200);
    assertThat(a.body())
        .contains("\"state\":\"SUCCEEDED\"")
        .contains("\"result\":{\"rows\":200}")
        .contains("\"progress\":{\"done\":2,\"total\":2}");
    for (String caller : List.of("globex usr_al", "acme usr_bob", "globex usr_ann orders:admin:long-runs:read")) {
      TestResponse read = r.call("GET", "/api/long-runs/" + id, caller);
      assertThat(read.status()).as(caller).isEqualTo(404);
      assertThat(read.tree().path("error").asString()).isEqualTo("NOT_FOUND");
      assertThat(r.call("POST", "/api/long-runs/" + id + "/cancel", caller).status()).as(caller).isEqualTo(404);
    }
    assertThat(r.call("GET", "/api/long-runs/" + id, "").status()).isEqualTo(401);
    assertThat(r.call("GET", "/api/long-runs/" + id, "acme usr_bob orders:admin:long-runs:read").status()).isEqualTo(200);
    assertThat(r.call("POST", "/api/long-runs/" + id + "/cancel", "acme usr_bob orders:admin:long-runs:read").status()).isEqualTo(403);
    a = r.call("POST", "/api/long-runs/" + id + "/cancel", "acme usr_ann");
    assertThat(a.status()).isEqualTo(200);
    assertThat(a.tree().path("state").asString()).isEqualTo("SUCCEEDED");
    a = r.call("GET", "/api/long-runs?state=SUCCEEDED&limit=1", "acme usr_ann");
    assertThat(a.status()).isEqualTo(200);
    assertThat(a.body()).contains("\"items\":[{\"id\":\"" + id).doesNotContain("nextCursor");
    assertThat(r.call("GET", "/api/long-runs?all=true", "acme usr_ann").status()).isEqualTo(403);
    assertThat(r.call("GET", "/api/long-runs?limit=500", "acme usr_ann").status()).isEqualTo(400);
    assertThat(r.call("GET", "/api/long-runs?state=PAUSED", "acme usr_ann").status()).isEqualTo(400);
    // the third export at once is refused by the use case, as 409
    r.call("POST", "/api/orders/exports", "acme usr_ann");
    r.call("POST", "/api/orders/exports", "acme usr_ann");
    a = r.call("POST", "/api/orders/exports", "acme usr_ann");
    assertThat(a.status()).isEqualTo(409);
    assertThat(a.tree().path("error").asString()).isEqualTo("LONG_RUN_LIMIT");

    // the operations are in the OpenAPI document
    OpenApiDocument doc =
        OpenApi.document(Rig.declareApp(Rig.Options.defaults().withPushes(), dir.resolve("doc"), r.database, r.clock).fw().declarations());
    assertThat(doc).isInstanceOf(OpenApiDocument.Written.class);
    String json = ((OpenApiDocument.Written) doc).json();
    for (String want : List.of("\"getLongRun\"", "\"listLongRuns\"", "\"cancelLongRun\"", "\"/api/long-runs/{id}\"", "\"RunView\"", "\"202\"")) {
      assertThat(json).contains(want);
    }
  }

  @Test
  void aResultWrittenUnderTheOldKeyIsStillServed() throws Exception {
    // the module proposed long-runs/{run}/{file} before 2026-12-04; the key is stored on the record,
    // so such an object stays readable after the key gained its client segment
    Rig r = rig();
    String id = r.startReport(ACME_ANN, new Rig.ReportParams("November", false, false, true));
    r.deliverAll();
    ResultObject object = r.read(ACME_ANN, id).object();
    assertThat(object).isNotNull();
    assertThat(object.key()).isEqualTo("long-runs/" + id + "/orders.csv");
    TestResponse a = r.call("GET", "/api/long-runs/" + id + "/result", "acme usr_ann");
    assertThat(a.status()).isEqualTo(200);
    assertThat(a.body()).isEqualTo("order,total\n1,10.00\n2,12.50\n");
  }

  @Test
  void aLargeResultIsAnObjectServedUnderTheReadRule() throws Exception {
    Rig r = rig();
    String id = r.startReport(ACME_ANN, Rig.ReportParams.titled("November"));
    assertThat(r.call("GET", "/api/long-runs/" + id + "/result", "acme usr_ann").status()).isEqualTo(404);
    r.deliverAll();
    Run run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.SUCCEEDED);
    ResultObject object = run.object();
    assertThat(object).isNotNull();
    assertThat(object.store()).isEqualTo("reports");
    assertThat(object.key()).isEqualTo("long-runs/acme/" + id + "/orders.csv");
    assertThat(object.bytes()).isEqualTo(28);
    TestResponse a = r.call("GET", "/api/long-runs/" + id, "acme usr_ann");
    JsonNode obj = a.tree().path("resultObject");
    assertThat(obj.path("href").asString()).isEqualTo("/api/long-runs/" + id + "/result");
    assertThat(obj.path("fileName").asString()).isEqualTo("orders.csv");
    assertThat(obj.path("contentType").asString()).isEqualTo("text/csv");
    assertThat(obj.path("bytes").asLong()).isEqualTo(28);
    // the view never shows where the object is kept
    assertThat(a.body()).doesNotContain("reports").doesNotContain("/" + id + "/orders.csv");
    a = r.call("GET", "/api/long-runs/" + id + "/result", "acme usr_ann");
    assertThat(a.status()).isEqualTo(200);
    assertThat(a.body()).isEqualTo("order,total\n1,10.00\n2,12.50\n");
    assertThat(a.header("Content-Type")).isEqualTo("text/csv");
    assertThat(a.header("Content-Disposition")).isEqualTo("attachment; filename=\"orders.csv\"");
    assertThat(a.header("X-Content-Type-Options")).isEqualTo("nosniff");
    assertThat(a.header("Cache-Control")).isEqualTo("private, no-store");
    for (String caller : List.of("globex usr_al", "acme usr_bob", "")) {
      TestResponse other = r.call("GET", "/api/long-runs/" + id + "/result", caller);
      assertThat(other.status()).as(caller).isNotEqualTo(200);
      assertThat(other.body()).doesNotContain("order,total");
    }
    // an object that is no longer kept is a 404, not an error
    r.stores().get("reports").delete(object.key());
    a = r.call("GET", "/api/long-runs/" + id + "/result", "acme usr_ann");
    assertThat(a.status()).isEqualTo(404);
    assertThat(a.tree().path("message").asString()).isEqualTo("The result of this run is no longer kept.");
  }

  static Rig.Options signingResults() {
    return Rig.Options.defaults().module(b -> b.readAll(READ_ALL).cancelAll(CANCEL_ALL).signedResults());
  }

  @Test
  void aResultIsARedirectToAShortLivedSignedUrlWhenTheModuleSignsResults() throws Exception {
    Rig r = rig(signingResults().env("OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL", "http://files.test"));
    String id = r.startReport(ACME_ANN, Rig.ReportParams.titled("November"));
    r.deliverAll();
    Run run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.SUCCEEDED);
    ResultObject object = run.object();
    assertThat(object).isNotNull();
    TestResponse a = r.call("GET", "/api/long-runs/" + id + "/result", "acme usr_ann");
    assertThat(a.status()).isEqualTo(303);
    assertThat(a.body()).isEmpty();
    assertThat(a.header("Cache-Control")).isEqualTo("private, no-store");
    assertThat(a.header("Referrer-Policy")).isEqualTo("no-referrer");
    // the location is a URL this application signed: for this object, as a download, for a minute
    URI loc = URI.create(String.valueOf(a.header("Location")));
    assertThat(loc.getScheme()).isEqualTo("http");
    assertThat(loc.getHost()).isEqualTo("files.test");
    String path = loc.getRawPath();
    SignedUrlCheck check = r.stores().verifySignedRequest("GET", path.substring(path.lastIndexOf('/') + 1), loc.getRawQuery());
    assertThat(check).isInstanceOf(SignedUrlCheck.Allowed.class);
    SignedRequest signed = ((SignedUrlCheck.Allowed) check).request();
    assertThat(signed.store().name()).isEqualTo("reports");
    assertThat(signed.method()).isEqualTo("GET");
    assertThat(signed.key()).isEqualTo(object.key());
    assertThat(signed.downloadName()).isEqualTo("orders.csv");
    assertThat(loc.getRawQuery()).contains("exp=" + r.clock.instant().plus(LongRuns.RESULT_LINK_EXPIRY).getEpochSecond() + "&");
    // the view's link stays the route's path, never a signed URL
    TestResponse view = r.call("GET", "/api/long-runs/" + id, "acme usr_ann");
    assertThat(view.tree().path("resultObject").path("href").asString()).isEqualTo("/api/long-runs/" + id + "/result");
    assertThat(view.body()).doesNotContain("files.test").doesNotContain("sig=");
    // the read rule comes first: nobody else is given a URL
    for (String caller : List.of("globex usr_al", "acme usr_bob", "")) {
      TestResponse other = r.call("GET", "/api/long-runs/" + id + "/result", caller);
      assertThat(other.status()).as(caller).isNotEqualTo(303);
      assertThat(other.header("Location")).as(caller).isNull();
    }
    // an object that is no longer kept is a 404 here, not a redirect to the store's error
    r.stores().get("reports").delete(object.key());
    a = r.call("GET", "/api/long-runs/" + id + "/result", "acme usr_ann");
    assertThat(a.status()).isEqualTo(404);
    assertThat(a.header("Location")).isNull();
    assertThat(a.tree().path("message").asString()).isEqualTo("The result of this run is no longer kept.");
  }

  @Test
  void aStoreThatCannotSignStillServesTheResultThroughTheApplication() throws Exception {
    // no public base URL: the memory store cannot sign a URL
    Rig r = rig(signingResults());
    String id = r.startReport(ACME_ANN, Rig.ReportParams.titled("November"));
    r.deliverAll();
    TestResponse a = r.call("GET", "/api/long-runs/" + id + "/result", "acme usr_ann");
    assertThat(a.status()).isEqualTo(200);
    assertThat(a.body()).isEqualTo("order,total\n1,10.00\n2,12.50\n");
    assertThat(a.header("Location")).isNull();
  }

  @Test
  void signedResultsNeedTheObjectStores() throws Exception {
    String problems = String.join("\n", refused(signingResults().withBare()));
    assertThat(problems).contains("signedResults() needs objectStores()");
  }

  // ---- pushes ---------------------------------------------------------------------------------------

  @Test
  void progressIsPushedOnATopicOfTheRunThrottledAndOnlyItsStarterMayFollowIt() throws Exception {
    // a step takes 400ms and the interval is 1s: of six continuing steps, every third is pushed
    Rig r = rig(Rig.Options.defaults().withPushes().stepTakes(Duration.ofMillis(400)));
    String id = r.startExport(ACME_ANN, 7);
    r.deliverAll();
    List<JsonNode> rows = r.pushes();
    List<String> states = new ArrayList<>();
    for (JsonNode p : rows) {
      assertThat(p.path("topic").asString()).isEqualTo("orders:long-run:usr_ann:" + id);
      assertThat(p.path("type").asString()).isEqualTo(LongRuns.PUSH_TYPE);
      JsonNode data = p.path("data");
      assertThat(data.size()).as(data.toString()).isEqualTo(6);
      assertThat(data.path("id").asString()).isEqualTo(id);
      assertThat(data.path("kind").asString()).isEqualTo("orders-export");
      states.add(data.path("state").asString());
    }
    // RUNNING, then progress after 3 steps (1.2s) and after 6 (2.4s), then SUCCEEDED
    assertThat(states).containsExactly("RUNNING", "RUNNING", "RUNNING", "SUCCEEDED");
    assertThat(rows.get(1).path("data").path("done").asLong()).isEqualTo(3);
    assertThat(rows.get(2).path("data").path("done").asLong()).isEqualTo(6);
    assertThat(rows.get(3).path("data").path("steps").asLong()).isEqualTo(7);

    // who may subscribe is the push module's rule, declared with the module's patterns
    String topic = "orders:long-run:usr_ann:" + id;
    Rule own = Rule.of(LongRuns.ownTopicPattern("orders"));
    assertThat(own.allows(ACME_ANN, topic)).isTrue();
    assertThat(own.allows(ACME_BOB, topic)).isFalse();
    Rule anyRun = Rule.of(LongRuns.anyTopicPattern("orders"), READ_ALL);
    assertThat(anyRun.allows(ACME_BOB, topic)).isFalse();
    assertThat(anyRun.allows(cx("acme", "usr_bob", READ_ALL), topic)).isTrue();

    // a run started without a principal has a topic nobody's own rule matches
    String none = r.startExport(cx("acme", ""), 1);
    r.deliverAll();
    List<JsonNode> last = r.pushes();
    assertThat(last).hasSize(6);
    assertThat(last.get(5).path("topic").asString()).isEqualTo("orders:long-run:_:" + none);
    assertThat(own.allows(ACME_ANN, "orders:long-run:_:" + none)).isFalse();
  }

  // ---- start-up -------------------------------------------------------------------------------------

  @Test
  void theModuleRefusesToStartWithoutItsPartitionsOrWithABadKind() throws Exception {
    assertThat(String.join("\n", refused(Rig.Options.defaults().withoutTable()))).contains("LongRuns.table(retention)");
    assertThat(String.join("\n", refused(Rig.Options.defaults().basePath("api/")))).contains("literal segments");
    assertThat(String.join("\n", refused(Rig.Options.defaults().env("LONGRUN_DISPATCH_POOL_ID", "not a pool id"))))
        .contains("longrun.dispatch-pool-id");
    Map<String, Kind<Rig.ExportParams, Rig.ExportCheckpoint, Rig.ExportResult>> bad =
        Map.of(
            "must match [a-z]", Kind.of("Orders Export", Rig.ExportParams.class, Rig.ExportCheckpoint.class, Rig.ExportResult.class),
            "maxActive must be", Rig.ORDERS_EXPORT.maxActive(0),
            "timeLimit must be", Rig.ORDERS_EXPORT.timeLimit(Duration.ofHours(25)),
            "stepAttempts must", Rig.ORDERS_EXPORT.stepAttempts(21));
    for (var e : bad.entrySet()) {
      List<String> problems = refused(Rig.Options.defaults().kinds((runs, stores) -> runs.handle(e.getValue(), Rig::exportPage)));
      assertThat(String.join("\n", problems)).as(e.getKey()).contains(e.getKey());
    }
    List<String> twice =
        refused(
            Rig.Options.defaults()
                .kinds(
                    (runs, stores) -> {
                      runs.handle(ORDERS_EXPORT, Rig::exportPage);
                      runs.handle(ORDERS_EXPORT, Rig::exportPage);
                    }));
    assertThat(String.join("\n", twice)).contains("handled twice");
  }

  @Test
  void theDispatchPoolIsNamedOnEveryJob() throws Exception {
    Rig r = rig(Rig.Options.defaults().env("LONGRUN_DISPATCH_POOL_ID", "pool_long"));
    r.startExport(ACME_ANN, 1);
    assertThat(r.count("SELECT count(*) FROM outbox_messages WHERE type = 'DISPATCH_JOB' AND payload::jsonb->>'dispatchPoolId' = 'pool_long'"))
        .isEqualTo(2);
  }

  @Test
  void aRunOfAKindThisProcessDoesNotKnowIsDeferred() throws Exception {
    Rig r = rig();
    String id = r.startExport(ACME_ANN, 1);
    // another replica, deployed without the kind, receives the job
    Pg.fixture().execute(r.database, "UPDATE fw_long_runs SET kind = 'orders-archive' WHERE id = '" + id + "'");
    assertThat(r.platform().deliver(r.jobs().get(0))).isEqualTo(new Disposition.Retry(Duration.ofSeconds(30)));
    assertThat(r.read(ACME_ANN, id).state()).isEqualTo(State.QUEUED);
  }
}
