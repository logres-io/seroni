package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import io.logres.seroni.database.PostgresFixture;
import java.nio.file.Path;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.time.Duration;
import java.util.List;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;

/**
 * {@code purgeWhenFinished} (workflows contract section 4): whatever ends the run, nothing of what
 * the application gave it is left, and everything stays until then.
 */
class WorkflowPurgeTest {

  private static final String SECRET = "s3cret";

  record Data(String how, String text) {}

  /** The ways a run ends; {@code parked} runs wait in a second state until something ends them. */
  enum Ending {
    COMPLETED("COMPLETED", null, false),
    FAILED_BY_STATE("FAILED", "REFUSED", false),
    ATTEMPTS_USED_UP("FAILED", "STEP_FAILED", false),
    UNDECLARED_TRANSITION("FAILED", "UNDECLARED_TRANSITION", false),
    DEADLINE("FAILED", "TIMED_OUT", true),
    CANCELLED("CANCELLED", null, true),
    CANCELLED_BY_OPERATOR("CANCELLED", null, true);

    final String state;
    final String errorCode;
    final boolean parked;

    Ending(String state, String errorCode, boolean parked) {
      this.state = state;
      this.errorCode = errorCode;
      this.parked = parked;
    }
  }

  private static final Token<String> FIRST = Token.of("first", String.class);
  private static final Token<String> SECOND = Token.of("second", String.class);
  private static final Token<String> NEVER = Token.of("never", String.class);

  private static PostgresFixture pg;

  @BeforeAll
  static void start() {
    pg = PostgresFixture.start();
  }

  @AfterAll
  static void stop() {
    pg.close();
  }

  private static WorkflowKind<Data, Data, Data> register(Workflows wf, boolean purge) {
    var kind =
        WorkflowKind.builder("purge", Data.class, Data.class, Data.class)
            .initialState("first")
            .timeLimit(Duration.ofHours(1))
            .purgeWhenFinished(purge)
            .build();
    wf.register(
        WorkflowSpec.define(kind, in -> in)
            .waitState(
                "first",
                (meta, data) ->
                    WaitSpec.<Data>create()
                        .onSignal(
                            FIRST.forKey("k"),
                            (c, p) ->
                                Transition.goTo(
                                    Ending.valueOf(c.data().how()).parked ? "parked" : "last",
                                    new Data(c.data().how(), p))),
                StateOptions.builder().transitionsTo("parked", "last").build())
            .waitState(
                "parked",
                (meta, data) ->
                    WaitSpec.<Data>create()
                        .onSignal(NEVER.forKey("k"), (c, p) -> Transition.goTo("last", c.data())),
                StateOptions.builder().transitionsTo("last").build())
            .txState("last", WorkflowPurgeTest::last, StateOptions.builder().retries(1).terminal().build()));
    return kind;
  }

  private static Transition<Data> last(TxContext<Data> c) {
    return switch (Ending.valueOf(c.data().how())) {
      case FAILED_BY_STATE -> Transition.fail("REFUSED", "It was refused.", c.data());
      case ATTEMPTS_USED_UP -> throw new IllegalStateException("no luck");
      case UNDECLARED_TRANSITION -> Transition.goTo("first", c.data());
      default -> Transition.complete(c.data(), c.data());
    };
  }

  /** Runs a workflow to {@code ending}, with one signal it took and one it never did. */
  private static String runTo(WorkflowRig rig, Workflows wf, Ending ending, boolean purge) throws Exception {
    var kind = register(wf, purge);
    String run =
        wf.startDirect(
            rig.cx,
            kind,
            new Data(ending.name(), SECRET),
            WorkflowOptions.StartOptions.create()
                .claim(SECOND.forKey("k"))
                .pinEnumFlag("flag", SECRET));
    deliverDue(rig, wf);
    execute(rig, "UPDATE fw_workflow_transitions SET detail = '{\"note\":\"" + SECRET + "\"}'");
    wf.resumeDirect(rig.cx, SECOND.forKey("k"), SECRET, WorkflowOptions.ResumeOptions.create());
    wf.resumeDirect(rig.cx, FIRST.forKey("k"), SECRET, WorkflowOptions.ResumeOptions.create());
    deliverDue(rig, wf);
    if (ending.parked) {
      assertThat(rig.column(run, "state")).isEqualTo("WAITING");
      assertThat(left(rig)).contains("runs", "resumes", "transitions"); // it is not over yet
    }
    switch (ending) {
      case DEADLINE -> {
        rig.time.set(rig.time.get().plus(Duration.ofHours(2)));
        wf.deliver(rig.cx, WorkflowDelivery.deadline(run));
      }
      case CANCELLED -> wf.cancelDirect(rig.cx, run, "no longer needed");
      case CANCELLED_BY_OPERATOR -> wf.operatorCancel(rig.cx, run, "no longer needed", false);
      default -> {}
    }
    deliverDue(rig, wf);
    assertThat(rig.column(run, "state")).isEqualTo(ending.state);
    assertThat(rig.column(run, "error_code")).isEqualTo(ending.errorCode);
    return run;
  }

  /** Delivers every job that is due; the deadline's timer, which a test fires itself, is dropped. */
  private static void deliverDue(WorkflowRig rig, Workflows wf) {
    rig.jobs.removeIf(job -> job.scheduledFor() != null);
    rig.drain(wf);
  }

  /** The tables that still hold the secret anywhere in a row. */
  private static List<String> left(WorkflowRig rig) throws Exception {
    String found =
        rig.cell(
            """
            SELECT concat_ws(',',
              (SELECT 'runs' FROM fw_workflow_runs t WHERE t::text LIKE '%%%1$s%%' LIMIT 1),
              (SELECT 'resumes' FROM fw_workflow_resumes t WHERE t::text LIKE '%%%1$s%%' LIMIT 1),
              (SELECT 'transitions' FROM fw_workflow_transitions t WHERE t::text LIKE '%%%1$s%%' LIMIT 1))
            """
                .formatted(SECRET));
    return found.isEmpty() ? List.of() : List.of(found.split(","));
  }

  private static void execute(WorkflowRig rig, String sql) throws SQLException {
    try (var conn = DriverManager.getConnection(rig.url, pg.username(), pg.password());
        var st = conn.createStatement()) {
      st.executeUpdate(sql);
    }
  }

  @ParameterizedTest
  @EnumSource
  void everyEndingLeavesNothingOfWhatTheRunWasGiven(Ending ending, @TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      String run = runTo(rig, wf, ending, true);

      assertThat(left(rig)).isEmpty();
      for (String column : List.of("input", "data", "output", "pinned_flags")) {
        assertThat(rig.column(run, column)).as(column).isNull();
      }
      assertThat(rig.column(run, "purged_at"))
          .isNotNull()
          .isEqualTo(rig.column(run, "finished_at"));
      assertThat(
              rig.cell(
                  "SELECT count(*) || ' ' || count(consumed_at) || ' ' || count(payload) FROM fw_workflow_resumes"))
          .as("signals, those taken, those with a payload")
          .isEqualTo("2 1 0");
    }
  }

  @ParameterizedTest
  @EnumSource(names = {"COMPLETED", "FAILED_BY_STATE", "CANCELLED"})
  void aRunThatIsNotPurgedKeepsItAll(Ending ending, @TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      String run = runTo(rig, rig.engine(), ending, false);

      assertThat(left(rig)).containsExactly("runs", "resumes", "transitions");
      assertThat(rig.column(run, "purged_at")).isNull();
    }
  }

  @Test
  void anOperatorCannotRetryAPurgedRun(@TempDir Path dir) throws Exception {
    try (WorkflowRig rig = new WorkflowRig(pg, dir)) {
      Workflows wf = rig.engine();
      String run = runTo(rig, wf, Ending.FAILED_BY_STATE, true);

      assertThatThrownBy(() -> wf.operatorRetry(rig.cx, run, "again", false))
          .isInstanceOf(IllegalStateException.class)
          .hasMessage("a purged run cannot be retried");
      assertThat(rig.column(run, "state")).isEqualTo("FAILED");
    }
  }
}
