package io.logres.seroni.longrun;

import static io.logres.seroni.longrun.Rig.ACME_ANN;
import static io.logres.seroni.longrun.Rig.ACME_BOB;
import static io.logres.seroni.longrun.Rig.GLOBEX_AL;
import static io.logres.seroni.longrun.Rig.T0;
import static io.logres.seroni.longrun.Rig.data;
import static org.assertj.core.api.Assertions.assertThat;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;

/** The event of a run that ended (contract section 10a): the Go build's event_test.go. */
class EndEventTest extends Rigs {

  static List<String> names(JsonNode data) {
    List<String> out = new ArrayList<>(data.propertyNames());
    out.sort(null);
    return out;
  }

  @Test
  void aRunThatSucceedsWritesOneEndEventWithItsEndAndNoneBefore() throws Exception {
    // a budget of nothing: every step is a delivery of its own, so the test sees the run between steps
    Rig r = rig(Rig.Options.defaults().env("LONGRUN_DELIVERY_BUDGET", "0s"));
    String id = r.startExport(ACME_ANN, 3);
    assertThat(r.endedEvents(id)).as("an end event for a queued run").isEmpty();
    LongRunTestPlatform.Job work = r.jobs().get(0);
    r.clock.advance(Duration.ofSeconds(2));
    r.platform().deliver(work);
    // QUEUED to RUNNING and a step that continues are changes, not endings
    Run one = r.read(ACME_ANN, id);
    assertThat(one.state()).isEqualTo(State.RUNNING);
    assertThat(one.steps()).isEqualTo(1);
    assertThat(r.endedEvents(id)).as("an end event for a running run").isEmpty();
    r.clock.advance(Duration.ofSeconds(3));
    r.deliverAll();
    Run run = r.read(ACME_ANN, id);
    assertThat(run.state()).isEqualTo(State.SUCCEEDED);

    JsonNode e = r.endedEvent(id);
    assertThat(e.path("type").asString()).isEqualTo("orders:long-run:run:ended");
    assertThat(e.path("source").asString()).isEqualTo("orders:long-run");
    assertThat(e.path("subject").asString()).isEqualTo("long-run.run." + id);
    assertThat(e.path("messageGroup").asString()).isEqualTo("long-run:run:" + id);
    assertThat(e.path("clientCode").asString()).isEqualTo("acme");
    assertThat(e.path("correlationId").asString()).isEqualTo(ACME_ANN.correlationId().value());
    // the worker made the change: the event's principal is the delivery's service principal
    assertThat(e.path("contextData").size()).isEqualTo(1);
    assertThat(Rig.principal(e)).isEqualTo(LongRunTestPlatform.SERVICE_PRINCIPAL);
    JsonNode got = data(e);
    assertThat(got.path("id").asString()).isEqualTo(id);
    assertThat(got.path("kind").asString()).isEqualTo("orders-export");
    assertThat(got.path("state").asString()).isEqualTo("SUCCEEDED");
    assertThat(got.has("errorCode")).isFalse();
    assertThat(got.path("startedBy").asString()).isEqualTo("usr_ann");
    assertThat(Instant.parse(got.path("createdAt").asString())).isEqualTo(T0);
    assertThat(Instant.parse(got.path("startedAt").asString())).isEqualTo(T0.plusSeconds(2));
    assertThat(Instant.parse(got.path("finishedAt").asString())).isEqualTo(T0.plusSeconds(5)).isEqualTo(run.finishedAt());
    // ids, a state and instants: never the parameters ({"pages":3}), the checkpoint or the result ({"rows":300})
    assertThat(names(got)).containsExactly("createdAt", "finishedAt", "id", "kind", "startedAt", "startedBy", "state");
    assertThat(e.path("data").asString()).doesNotContain("pages").doesNotContain("rows");

    // every job of the run delivered again by a platform that remembers none, and its timer an hour
    // later: one ending, one event
    LongRunTestPlatform again = LongRunTestPlatform.of(r.runs, r.clock);
    r.clock.advance(Duration.ofHours(1));
    assertThat(again.run()).isEqualTo(4);
    assertThat(r.endedEvents(id)).hasSize(1);
  }

  @Test
  void everyWayARunEndsWritesOneEndEventWithItsStateAndCode() throws Exception {
    Rig r = rig();

    // cancelled before a delivery reached it: no startedAt
    String cancelled = r.startExport(ACME_ANN, 3);
    r.runs.cancel(ACME_ANN, cancelled);
    assertThat(r.endedEvents(cancelled)).as("a cancel request is a mark, not an ending").isEmpty();
    r.deliverAll();
    JsonNode c = data(r.endedEvent(cancelled));
    assertThat(c.path("state").asString()).isEqualTo("CANCELLED");
    assertThat(c.has("errorCode")).isFalse();
    assertThat(c.has("startedAt")).isFalse();
    assertThat(c.path("startedBy").asString()).isEqualTo("usr_ann");
    assertThat(names(c)).containsExactly("createdAt", "finishedAt", "id", "kind", "startedBy", "state");

    // failed by its step, with the application's code; the message written for the reader stays on the run
    String rejected = r.startReport(ACME_BOB, new Rig.ReportParams("Q4", true, false));
    r.deliverAll();
    JsonNode f = data(r.endedEvent(rejected));
    assertThat(f.path("state").asString()).isEqualTo("FAILED");
    assertThat(f.path("errorCode").asString()).isEqualTo("REPORT_EMPTY");
    assertThat(f.path("kind").asString()).isEqualTo("orders-report");
    assertThat(f.path("startedBy").asString()).isEqualTo("usr_bob");
    assertThat(r.endedEvent(rejected).path("data").asString()).doesNotContain("no orders").doesNotContain("Q4");

    // failed because a step kept failing: three attempts, each after its backoff
    r.onStep(
        s -> {
          throw new java.io.IOException("the warehouse of customer 4711 is unreachable");
        });
    String broken = r.startExport(ACME_ANN, 3);
    for (int i = 0; i < 3; i++) {
      r.deliverAll();
      if (r.read(ACME_ANN, broken).state() == State.RUNNING) {
        assertThat(r.endedEvents(broken)).as("an end event for a run that waits for its retry").isEmpty();
      }
      r.clock.advance(Duration.ofMinutes(1));
    }
    r.onStep(null);
    JsonNode b = data(r.endedEvent(broken));
    assertThat(b.path("state").asString()).isEqualTo("FAILED");
    assertThat(b.path("errorCode").asString()).isEqualTo(LongRuns.CODE_STEP_FAILED);
    assertThat(r.endedEvent(broken).path("data").asString()).doesNotContain("4711");

    // stopped at its time limit by its timer: FAILED with TIMED_OUT
    String late = r.startExport(GLOBEX_AL, 3);
    r.clock.advance(Duration.ofMinutes(31));
    for (LongRunTestPlatform.Job j : r.jobs()) {
      if (j.delivery().run().equals(late) && j.delivery().deadline()) {
        r.platform().deliver(j);
      }
    }
    JsonNode timedOut = r.endedEvent(late);
    assertThat(timedOut.path("clientCode").asString()).isEqualTo("globex");
    JsonNode t = data(timedOut);
    assertThat(t.path("state").asString()).isEqualTo("FAILED");
    assertThat(t.path("errorCode").asString()).isEqualTo(LongRuns.CODE_TIMED_OUT);
    assertThat(t.has("startedAt")).isFalse();
    assertThat(t.path("startedBy").asString()).isEqualTo("usr_al");
    // the work job arriving after the end changes nothing and writes nothing
    r.deliverAll();
    for (String run : List.of(cancelled, rejected, broken, late)) {
      r.endedEvent(run);
    }
  }
}
