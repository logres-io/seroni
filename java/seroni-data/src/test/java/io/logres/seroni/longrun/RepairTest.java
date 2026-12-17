package io.logres.seroni.longrun;

import static io.logres.seroni.longrun.Rig.ACME_ANN;
import static io.logres.seroni.longrun.Rig.GLOBEX_AL;
import static io.logres.seroni.longrun.Rig.T0;
import static io.logres.seroni.longrun.Rig.cx;
import static io.logres.seroni.longrun.Rig.data;
import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.context.Context;
import io.logres.seroni.locks.AcquireResult;
import io.logres.seroni.locks.LockKey;
import io.logres.seroni.locks.LockStore;
import io.logres.seroni.locks.Locks;
import io.logres.seroni.locks.ReleaseResult;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/** The repair loop (contract section 9.1): the Go build's repair_test.go. */
class RepairTest extends Rigs {

  @BeforeAll
  static void firstPassAtOnce() {
    // a repair loop that is switched on makes its first pass at once, not a minute after start-up
    LongRuns.repairFirstDelay = Duration.ofMillis(30);
  }

  @Test
  void theRepairEndsARunNothingEndedAtItsDeadlineOnceAndLeavesEveryOtherRunAlone() throws Exception {
    try (LogCapture logs = LogCapture.start()) {
      // a time limit of 30 minutes (the kind's) and a grace of 10 (the default); every step is a delivery
      Rig r = rig(Rig.Options.defaults().env("LONGRUN_DELIVERY_BUDGET", "0s"));
      Context acmeCy = cx("acme", "usr_cy");
      Context globexBo = cx("globex", "usr_bo");

      // a run that finished in time
      String finished = r.startExport(ACME_ANN, 2);
      r.deliverAll();
      Run done = r.read(ACME_ANN, finished);
      assertThat(done.state()).isEqualTo(State.SUCCEEDED);
      // two runs the platform lost: one before any delivery, one after its first step
      String lostQueued = r.startExport(ACME_ANN, 3);
      String lostRunning = r.startExport(acmeCy, 3);
      for (LongRunTestPlatform.Job j : r.jobs()) {
        if (j.delivery().run().equals(lostRunning) && !j.delivery().deadline()) {
          r.platform().deliver(j);
        }
      }
      Run running = r.read(acmeCy, lostRunning);
      assertThat(running.state()).isEqualTo(State.RUNNING);
      assertThat(running.steps()).isEqualTo(1);
      // a run a delivery is working on when the pass comes by: the test holds its lock as a step does
      String busy = r.startExport(GLOBEX_AL, 3);

      // 35 minutes on: the deadline of the three passed five minutes ago, which is inside the grace.
      // The timer may only be late, so the repair ends nothing.
      r.clock.advance(Duration.ofMinutes(35));
      assertThat(r.runs.repair()).as("a pass inside the grace").isZero();
      // a run started now (deadline 1:05) is overdue by five minutes at the pass below: inside the grace too
      String inGrace = r.startExport(globexBo, 3);

      // 1:10 after the start: the three are 40 minutes past their deadline, the last one five
      r.clock.advance(Duration.ofMinutes(35));
      try (Connection held = r.dataSource.getConnection()) {
        held.setAutoCommit(false);
        try (PreparedStatement ps = held.prepareStatement("SELECT pg_advisory_xact_lock(hashtextextended('fw-long-run:' || ?, 0))")) {
          ps.setString(1, busy);
          ps.executeQuery().close();
        }
        Instant now = r.clock.instant();
        assertThat(r.runs.repair()).as("the two lost runs").isEqualTo(2);
        record Lost(Context cx, String id, int steps) {}
        for (Lost c : List.of(new Lost(ACME_ANN, lostQueued, 0), new Lost(acmeCy, lostRunning, 1))) {
          Run run = r.read(c.cx(), c.id());
          assertThat(run.state()).isEqualTo(State.FAILED);
          assertThat(run.errorCode()).isEqualTo(LongRuns.CODE_TIMED_OUT);
          assertThat(run.steps()).isEqualTo(c.steps());
          assertThat(run.finishedAt()).isEqualTo(now);
          assertThat(run.errorMessage()).isNotEmpty();
          // the same ending as the timer's: one end event, by the repair's principal, with the run's correlation id
          JsonNode event = r.endedEvent(c.id());
          JsonNode e = data(event);
          assertThat(e.path("state").asString()).isEqualTo("FAILED");
          assertThat(e.path("errorCode").asString()).isEqualTo(LongRuns.CODE_TIMED_OUT);
          assertThat(Instant.parse(e.path("finishedAt").asString())).isEqualTo(now);
          assertThat(event.path("correlationId").asString()).isEqualTo(c.cx().correlationId().value());
          assertThat(Rig.principal(event)).isEqualTo(LongRuns.REPAIR_PRINCIPAL);
          // one line per repaired run, with ids only
          assertThat(logs.text().lines())
              .anyMatch(
                  l ->
                      l.contains("WARN")
                          && l.contains("long run repaired: nothing had ended it at its deadline, so its dispatch jobs were lost")
                          && l.contains("run=" + c.id())
                          && l.contains("kind=orders-export"));
        }
        assertThat(r.metric("fw_longrun_repaired_total", "orders-export")).isEqualTo(2);
        assertThat(r.metric("fw_longrun_finished_total", "orders-export", "FAILED")).isEqualTo(2);
        // left alone: the finished run, the one inside the grace, the one being worked on
        Run after = r.read(ACME_ANN, finished);
        assertThat(after.state()).isEqualTo(State.SUCCEEDED);
        assertThat(after.updatedAt()).isEqualTo(done.updatedAt());
        assertThat(r.read(globexBo, inGrace).state()).isEqualTo(State.QUEUED);
        assertThat(r.read(GLOBEX_AL, busy).state()).isEqualTo(State.QUEUED);
        assertThat(r.endedEvents(busy)).isEmpty();

        // a second pass finds nothing to do: a run is repaired once
        assertThat(r.runs.repair()).isZero();
        assertThat(r.metric("fw_longrun_repaired_total", "orders-export")).isEqualTo(2);
        // the delivery lets go without ending the run: the next pass ends it
        held.rollback();
      }
      assertThat(r.runs.repair()).isEqualTo(1);
      Run free = r.read(GLOBEX_AL, busy);
      assertThat(free.state()).isEqualTo(State.FAILED);
      assertThat(free.errorCode()).isEqualTo(LongRuns.CODE_TIMED_OUT);
      // the lost jobs turn up after all: they find the runs ended and change nothing
      r.deliverAll();
      for (String id : List.of(lostQueued, lostRunning, busy)) {
        assertThat(r.endedEvents(id)).as(id).hasSize(1);
      }
    }
  }

  @Test
  void twoReplicasThatRepairAtOnceEndEachRunOnce() throws Exception {
    Rig a = rig();
    Rig b = rig(Rig.Options.defaults().database(a.database));
    List<String> ids = new ArrayList<>();
    List<String> clients = List.of("acme", "globex", "initech", "umbrella", "hooli");
    for (String c : clients) {
      for (int i = 0; i < 2; i++) { // the kind's limit: two active runs per client
        ids.add(a.startExport(cx(c, "usr_ann"), 3));
      }
    }
    a.clock.advance(Duration.ofHours(2));
    b.clock.advance(Duration.ofHours(2));

    List<CompletableFuture<Integer>> passes = new ArrayList<>();
    for (Rig replica : List.of(a, b)) {
      passes.add(
          CompletableFuture.supplyAsync(
              () -> {
                try {
                  return replica.runs.repair();
                } catch (Exception e) {
                  throw new RuntimeException(e);
                }
              }));
    }
    int first = passes.get(0).get();
    int second = passes.get(1).get();
    // a run one replica holds is left by the other, so a second pass may be needed; it ends the rest
    int rest = a.runs.repair();
    assertThat(first + second + rest).isEqualTo(ids.size());
    assertThat(a.metric("fw_longrun_repaired_total", "orders-export") + b.metric("fw_longrun_repaired_total", "orders-export"))
        .isEqualTo(ids.size());
    for (int i = 0; i < ids.size(); i++) {
      Run run = a.read(cx(clients.get(i / 2), "usr_ann"), ids.get(i));
      assertThat(run.state()).isEqualTo(State.FAILED);
      assertThat(run.errorCode()).isEqualTo(LongRuns.CODE_TIMED_OUT);
      assertThat(a.endedEvents(ids.get(i))).hasSize(1);
    }
    assertThat(a.runs.repair() + b.runs.repair()).isZero();
  }

  @Test
  void theRepairLoopRunsBehindItsLockSoOneReplicaLooks() throws Exception {
    // a run whose jobs are lost, two hours old
    Rig seed = rig();
    String id = seed.startExport(ACME_ANN, 3);
    Instant later = T0.plus(Duration.ofHours(2));
    seed.clock.set(later);

    // something else holds the loop's lock: neither replica's pass runs, and the run stays as it is
    LockStore holder = seed.lockStore;
    AcquireResult acquired = holder.tryAcquire(LockKey.service(LongRuns.REPAIR_LOCK_NAME), Duration.ofHours(1));
    assertThat(acquired).isInstanceOf(AcquireResult.Acquired.class);
    Rig.Options loopOn = Rig.Options.defaults().database(seed.database).at(later).withLocks().env("LONGRUN_REPAIR_INTERVAL", "1h");
    Rig a = rig(loopOn);
    Rig b = rig(loopOn);
    Rig.eventually(
        "the first pass of both replicas to be skipped",
        () ->
            a.metric("fw_background_runs_total", LongRuns.REPAIR_LOOP_NAME, "skipped") == 1
                && b.metric("fw_background_runs_total", LongRuns.REPAIR_LOOP_NAME, "skipped") == 1);
    assertThat(seed.read(ACME_ANN, id).state()).isEqualTo(State.QUEUED);
    assertThat(a.metric("fw_longrun_repaired_total", "orders-export") + b.metric("fw_longrun_repaired_total", "orders-export")).isZero();

    // the lock is free: the replica that starts now takes it for its first pass and ends the run
    assertThat(holder.release(((AcquireResult.Acquired) acquired).lease())).isInstanceOf(ReleaseResult.Released.class);
    Rig c = rig(loopOn);
    Rig.eventually(
        "the replica that holds the lock to repair the run", () -> c.metric("fw_longrun_repaired_total", "orders-export") == 1);
    Run run = seed.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.FAILED);
    assertThat(run.errorCode()).isEqualTo(LongRuns.CODE_TIMED_OUT);
    Rig.eventually(
        "the loop's run to be counted", () -> c.metric("fw_background_runs_total", LongRuns.REPAIR_LOOP_NAME, "success") == 1);
    assertThat(seed.endedEvents(id)).hasSize(1);
  }

  @Test
  void theRepairLoopIsOffAtZeroAndItsSettingsAreChecked() throws Exception {
    // the rig's default is 0s: no loop, so no health check of one
    Rig r = rig();
    assertThat(r.healthChecks()).noneMatch(name -> name.contains(LongRuns.REPAIR_LOOP_NAME));
    Rig on = rig(Rig.Options.defaults().env("LONGRUN_REPAIR_INTERVAL", "1h"));
    assertThat(on.healthChecks()).contains("background:" + LongRuns.REPAIR_LOOP_NAME);
    String problems =
        String.join("\n", refused(Rig.Options.defaults().env("LONGRUN_REPAIR_INTERVAL", "30s", "LONGRUN_REPAIR_GRACE", "10s")));
    assertThat(problems).contains("longrun.repair-interval").contains("must be 0s (off) or from 1m to 24h").contains("longrun.repair-grace");
  }

  @Test
  void theRepairLookReadsTheActiveRunsThroughTheirIndexNotTheTable() throws Exception {
    Rig r = rig();
    // one active run, and five thousand finished ones beside it in the same partition
    String active = r.startExport(ACME_ANN, 3);
    String finished = r.startExport(GLOBEX_AL, 1);
    r.deliverAll();
    var pg = Pg.fixture();
    pg.execute(
        r.database,
        "INSERT INTO fw_long_runs (id, client_id, kind, state, principal_id, correlation_id, created_at, updated_at, started_at,"
            + " finished_at, deadline_at, params, result) SELECT id || lpad(g::text, 5, '0'), client_id, kind, state, principal_id,"
            + " correlation_id, created_at, updated_at, started_at, finished_at, deadline_at, params, result FROM fw_long_runs,"
            + " generate_series(1, 5000) g WHERE id = '"
            + finished
            + "'");
    pg.execute(r.database, "ANALYZE fw_long_runs");
    String partition = r.strings("SELECT tableoid::regclass::text FROM fw_long_runs WHERE id = ?", active).get(0);
    assertThat(r.count("SELECT count(*) FROM fw_long_runs WHERE tableoid = ?::regclass", partition)).isGreaterThanOrEqualTo(5000);
    List<String> plan = new ArrayList<>();
    try (Connection c = r.dataSource.getConnection();
        PreparedStatement ps = c.prepareStatement("EXPLAIN " + LongRuns.SELECT_OVERDUE)) {
      LongRuns.bind(ps, r.clock.instant(), "", 100);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          plan.add(rs.getString(1));
        }
      }
    }
    String text = String.join("\n", plan);
    // the partial index of the active runs (fw_long_runs_active on the parent) on that partition
    String index = r.strings("SELECT indexname FROM pg_indexes WHERE tablename = ? AND indexdef LIKE '%WHERE%'", partition).get(0);
    assertThat(text).as(text).contains(index).doesNotContain("Seq Scan on " + partition);
  }
}
