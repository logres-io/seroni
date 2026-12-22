package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.database.PostgresFixture;
import io.logres.seroni.httpclient.HttpCapture;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Origin;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import io.logres.seroni.trace.Tracer;
import io.logres.seroni.usecase.DispatchJob;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.io.TempDir;

/**
 * What the shared vector ({@link WorkflowFailuresVectorTest}) does not reach of workflows contract
 * section 7a: failures that come from the data, the database or the thread, and the repair pass.
 */
@Timeout(60)
class WorkflowFailureTest {

  record Data(String text) {}

  private static final WorkflowOptions.StartOptions NO_OPTIONS = WorkflowOptions.StartOptions.create();
  private static final Token<String> APPROVAL = Token.of("approval", String.class);

  private static PostgresFixture pg;

  @BeforeAll
  static void start() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  private static StateOptions.Builder opts() {
    return StateOptions.builder();
  }

  private static WorkflowKind<String, Data, String> kind(String name) {
    return WorkflowKind.builder(name, String.class, Data.class, String.class).initialState("a").build();
  }

  private static Transition<Data> done(TxContext<Data> c) {
    return Transition.complete("ok", c.data());
  }

  /** A run of one external state {@code a}, then {@code done}. */
  private static WorkflowKind<String, Data, String> external(
      Workflows wf, String name, WorkflowSpec.ExternalHandler<Data> handler, StateOptions.Builder a) {
    var kind = kind(name);
    wf.register(
        WorkflowSpec.define(kind, Data::new)
            .externalState("a", handler, a.transitionsTo("done").build())
            .txState("done", WorkflowFailureTest::done, opts().terminal().build()));
    return kind;
  }

  private static WorkflowKind<String, Data, String> transactional(
      Workflows wf, String name, WorkflowSpec.TxHandler<Data> handler) {
    var kind = kind(name);
    wf.register(
        WorkflowSpec.define(kind, Data::new)
            .txState("a", handler, opts().transitionsTo("done").build())
            .txState("done", WorkflowFailureTest::done, opts().terminal().build()));
    return kind;
  }

  private static void assertEnded(WorkflowRig rig, String run, String code, String message) throws Exception {
    assertThat(rig.column(run, "state")).isEqualTo("FAILED");
    assertThat(rig.column(run, "error_code")).isEqualTo(code);
    assertThat(rig.column(run, "error_message")).isEqualTo(message);
  }

  @Test
  void aTimeoutUpdaterThatThrowsEndsTheRun(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      var kind = kind("updater");
      wf.register(
          WorkflowSpec.define(kind, Data::new)
              .waitState(
                  "a",
                  (meta, data) ->
                      WaitSpec.<Data>create()
                          .onSignal(APPROVAL.forKey("k1"), (c, p) -> Transition.goTo("done", c.data()))
                          .withTimeout(
                              Duration.ofHours(1),
                              "done",
                              d -> {
                                throw new IllegalStateException("updater");
                              }),
                  opts().transitionsTo("done").timeoutTarget("done").build())
              .txState("done", WorkflowFailureTest::done, opts().terminal().build()));
      String run = wf.startDirect(rig.cx, kind, "x", NO_OPTIONS);
      rig.drain(wf);
      rig.time.updateAndGet(t -> t.plus(Duration.ofHours(1)));
      rig.drain(wf);
      assertEnded(rig, run, "DATA_DECODE_FAILED", "Failed to update data on wait timeout.");
      assertThat(rig.cell("SELECT count(*) FROM fw_workflow_waits")).isEqualTo("0");
    }
  }

  @Test
  void aHandlerThatReturnsNoTransitionIsAFailedAttempt(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      String tx = wf.startDirect(rig.cx, transactional(wf, "null-tx", c -> null), "x", NO_OPTIONS);
      String ext = wf.startDirect(rig.cx, external(wf, "null-ext", c -> null, opts()), "x", NO_OPTIONS);
      rig.drain(wf);
      assertEnded(rig, tx, "STEP_FAILED", "State failed after exhausting retries.");
      assertEnded(rig, ext, "STEP_FAILED", "State failed after exhausting retries.");
    }
  }

  @Test
  void dataThatDoesNotDecodeEndsTheRun(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      String run =
          wf.startDirect(rig.cx, transactional(wf, "decode", c -> Transition.goTo("done", c.data())), "x", NO_OPTIONS);
      pg.execute(rig.url, "UPDATE fw_workflow_runs SET data = '[1]'");
      rig.drain(wf);
      assertThat(rig.column(run, "state")).isEqualTo("FAILED");
      assertThat(rig.column(run, "error_code")).isEqualTo("DATA_DECODE_FAILED");
    }
  }

  @Test
  void dataOverTheLimitEndsTheRun(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      Data large = new Data("x".repeat(70_000));
      String tx =
          wf.startDirect(
              rig.cx, transactional(wf, "large-tx", c -> Transition.goTo("done", large)), "x", NO_OPTIONS);
      String ext =
          wf.startDirect(
              rig.cx, external(wf, "large-ext", c -> Transition.goTo("done", large), opts().retries(3)), "x", NO_OPTIONS);
      rig.drain(wf);
      for (String run : List.of(tx, ext)) {
        assertThat(rig.column(run, "state")).isEqualTo("FAILED");
        assertThat(rig.column(run, "error_code")).isEqualTo("WORKFLOW_PAYLOAD_TOO_LARGE");
        assertThat(rig.ledger(run)).isEmpty();
      }
    }
  }

  @Test
  void aSqlErrorTheHandlerSwallowedIsAFailedAttempt(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      var kind =
          transactional(
              wf,
              "swallowed",
              c -> {
                try (var st = c.tx().connection().createStatement()) {
                  st.execute("SELECT 1/0");
                } catch (SQLException e) {
                  // goes on with a transaction PostgreSQL has aborted
                }
                return Transition.goTo("done", c.data());
              });
      String run = wf.startDirect(rig.cx, kind, "x", NO_OPTIONS);
      rig.drain(wf);
      assertEnded(rig, run, "STEP_FAILED", "State failed after exhausting retries.");
    }
  }

  @Test
  void whatAHandlerThatIgnoredItsStepTimeoutReturnsIsDropped(@TempDir Path dir) throws Exception {
    CountDownLatch returned = new CountDownLatch(1);
    CountDownLatch release = new CountDownLatch(1);
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      var kind =
          external(
              wf,
              "deaf",
              c -> {
                long end = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
                while (release.getCount() > 0 && System.nanoTime() < end) {
                  try {
                    boolean ignored = release.await(1, TimeUnit.SECONDS);
                  } catch (InterruptedException e) {
                    // a handler that does not react to its cancellation
                  }
                }
                returned.countDown();
                return Transition.goTo("done", c.data());
              },
              opts().stepTimeout(Duration.ofMillis(100)));
      String run = wf.startDirect(rig.cx, kind, "x", NO_OPTIONS);
      rig.drain(wf);
      assertEnded(rig, run, "STEP_FAILED", "State failed after exhausting retries.");
      assertThat(returned.getCount()).as("the delivery did not wait for the handler").isEqualTo(1);
      release.countDown();
      assertThat(returned.await(10, TimeUnit.SECONDS)).isTrue();
      assertThat(rig.ledger(run)).hasSize(1);
    } finally {
      release.countDown();
    }
  }

  @Test
  void anInterruptedDeliveryRecordsItsAttemptAndStaysInterrupted(@TempDir Path dir) throws Exception {
    CountDownLatch started = new CountDownLatch(2);
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      var ext =
          external(
              wf,
              "cut-ext",
              c -> {
                started.countDown();
                new CountDownLatch(1).await();
                return Transition.goTo("done", c.data());
              },
              opts());
      var tx =
          transactional(
              wf,
              "cut-tx",
              c -> {
                started.countDown();
                new CountDownLatch(1).await();
                return Transition.goTo("done", c.data());
              });
      for (var kind : List.of(ext, tx)) {
        String run = wf.startDirect(rig.cx, kind, "x", NO_OPTIONS);
        AtomicBoolean interrupted = new AtomicBoolean();
        long before = started.getCount();
        Thread delivery =
            Thread.ofVirtual()
                .start(
                    () -> {
                      rig.drain(wf);
                      interrupted.set(Thread.currentThread().isInterrupted());
                    });
        while (started.getCount() == before) {
          Thread.onSpinWait();
        }
        delivery.interrupt();
        delivery.join();
        assertEnded(rig, run, "STEP_FAILED", "State failed after exhausting retries.");
        assertThat(interrupted).isTrue();
      }
    }
  }

  @Test
  void anExternalHandlerSeesTheDeliverysSpanAndCapture(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      AtomicReference<String> trace = new AtomicReference<>();
      AtomicBoolean captured = new AtomicBoolean();
      var kind =
          external(
              wf,
              "traced",
              c -> {
                trace.set(Trace.context().orElseThrow().traceId().toString());
                captured.set(HttpCapture.CURRENT.isBound());
                return Transition.goTo("done", c.data());
              },
              opts());
      String run = wf.startDirect(rig.cx, kind, "x", NO_OPTIONS);
      Span root = Tracer.builder(rig.clock).build().root(Kind.INTERNAL, "delivery", Origin.none());
      ScopedValue.where(HttpCapture.CURRENT, exchange -> {}).run(() -> root.run(() -> rig.drain(wf)));
      assertThat(rig.column(run, "state")).isEqualTo("COMPLETED");
      assertThat(trace).hasValue(root.context().orElseThrow().traceId().toString());
      assertThat(captured).isTrue();
    }
  }

  @Test
  void aSignalAndARunEnteringItsWaitDoNotMissEachOther(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      var kind = kind("claimed");
      wf.register(
          WorkflowSpec.define(kind, Data::new)
              .waitState(
                  "a",
                  (meta, data) ->
                      WaitSpec.<Data>create()
                          .onSignal(APPROVAL.forKey("k1"), (c, p) -> Transition.goTo("done", c.data())),
                  opts().transitionsTo("done").build())
              .txState("done", WorkflowFailureTest::done, opts().terminal().build()));
      String run =
          wf.startDirect(
              rig.cx, kind, "x", WorkflowOptions.StartOptions.create().claim(APPROVAL.forKey("k1")));
      rig.jobs.clear();

      // a turn of the engine that has entered the wait and has not committed yet
      Thread resume;
      AtomicReference<Throwable> failure = new AtomicReference<>();
      try (Connection turn = DriverManager.getConnection(rig.url, pg.username(), pg.password());
          var st = turn.createStatement()) {
        turn.setAutoCommit(false);
        st.execute("SELECT 1 FROM fw_workflow_runs FOR UPDATE");
        st.execute("UPDATE fw_workflow_waits SET waiting = true");
        st.execute("UPDATE fw_workflow_runs SET state = 'WAITING'");
        resume =
            Thread.ofVirtual()
                .start(
                    () -> {
                      try {
                        wf.resumeDirect(
                            rig.cx, APPROVAL.forKey("k1"), "yes", WorkflowOptions.ResumeOptions.create());
                      } catch (SQLException | RuntimeException e) {
                        failure.set(e);
                      }
                    });
        while (resume.isAlive()
            && rig.cell("SELECT count(*) FROM pg_locks WHERE NOT granted").equals("0")) {
          Thread.onSpinWait();
        }
        turn.commit();
      }
      resume.join();
      assertThat(failure).hasNullValue();
      assertThat(rig.jobs).as("the signal's wake-up").hasSize(1);
      rig.drain(wf);
      assertThat(rig.column(run, "state")).isEqualTo("COMPLETED");
    }
  }

  @Test
  void repairAdvancesARunLeftRunning(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      String run =
          wf.startDirect(rig.cx, external(wf, "stranded", c -> Transition.goTo("done", c.data()), opts()), "x", NO_OPTIONS);
      rig.jobs.clear(); // its hand-over job was lost
      pg.execute(rig.url, "UPDATE fw_workflow_runs SET state = 'RUNNING'");

      Duration grace = Workflows.REPAIR_GRACE.defaultValue();
      rig.time.updateAndGet(t -> t.plus(grace).plus(StateOptions.MAX_STEP_TIMEOUT));
      assertThat(wf.repair()).as("an attempt can still be at work").isZero();
      rig.time.updateAndGet(t -> t.plusSeconds(1));
      assertThat(wf.repair()).isEqualTo(1);
      assertThat(rig.column(run, "state")).isEqualTo("COMPLETED");
    }
  }

  @Test
  void repairGoesOnPastARunThatFails(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      AtomicReference<String> broken = new AtomicReference<>();
      Workflows wf =
          rig.engine(
              (DispatchJob job) -> {
                if (job.payload().contains(String.valueOf(broken.get()))) {
                  throw new IllegalStateException("the dispatcher refused the job");
                }
              });
      var kind = transactional(wf, "sleeper", c -> Transition.sleep(Duration.ofHours(1), "done", c.data()));
      broken.set("none yet");
      String first = wf.startDirect(rig.cx, kind, "x", NO_OPTIONS);
      String second = wf.startDirect(rig.cx, kind, "x", NO_OPTIONS);
      assertThat(first).isLessThan(second);
      broken.set(first);

      rig.time.updateAndGet(t -> t.plus(Duration.ofMinutes(11)));
      assertThat(wf.repair()).isEqualTo(1);
      assertThat(rig.column(second, "state")).isEqualTo("SLEEPING");
    }
  }
}
