package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.JsonVectors;
import java.io.IOException;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BiFunction;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * {@code conformance/workflows/failures.json}: failed attempts, repeated and overlapping deliveries
 * and time limits (workflows contract section 7a). The record is that of {@code ledger.json} with
 * one more member, {@code effects}: the rows the handlers committed. The reference is Go's {@code
 * go/workflow/failures_vector_test.go}.
 */
class WorkflowFailuresVectorTest extends WorkflowRunVector {

  private static final Duration BACKOFF = Duration.ofSeconds(10);
  private static final Set<String> KINDS =
      Set.of(
          "f-tx-flaky", "f-tx-sql-error", "f-wait", "f-signal-flaky", "f-signal-panic", "f-wait-panic",
          "f-late-failure", "f-late-success", "f-late-failure-active", "f-step-timeout");

  /** What a signal handler does before it completes the run. */
  private interface Before {
    void run(SignalContext<PData> c) throws Exception;
  }

  private static final Before NOTHING = c -> {};

  @Override
  Def define(String name, List<String> keys, AtomicReference<Workflows> workflows) {
    AtomicInteger calls = new AtomicInteger();
    var kind =
        kindOf(name, name.startsWith("f-late") ? "charge" : name.equals("f-step-timeout") ? "call" : "a").build();
    var spec = WorkflowSpec.define(kind, in -> new PData(0));
    return new Def(
        kind,
        switch (name) {
          case "f-tx-flaky" ->
              spec.txState(
                      "a",
                      c -> {
                        effect(c.tx().connection(), c.meta().id(), "a");
                        if (calls.incrementAndGet() == 1) {
                          throw new IOException("flaky");
                        }
                        return Transition.goTo("done", plusOne(c.data()));
                      },
                      opts().transitionsTo("done").retries(3).backoff(BACKOFF).build())
                  .txState("done", WorkflowFailuresVectorTest::done, opts().terminal().build());
          case "f-tx-sql-error" ->
              spec.txState(
                      "a",
                      c -> {
                        effect(c.tx().connection(), c.meta().id(), "a");
                        try (var st = c.tx().connection().createStatement()) {
                          st.execute("SELECT 1/0");
                        }
                        return Transition.goTo("done", c.data());
                      },
                      opts().transitionsTo("done").retries(2).backoff(BACKOFF).build())
                  .txState("done", WorkflowFailuresVectorTest::done, opts().terminal().build());
          case "f-wait" -> toWait(spec, approval(NOTHING), opts());
          case "f-signal-flaky" ->
              toWait(spec, approval(flaky(calls, new IOException("flaky"))), opts().retries(2).backoff(BACKOFF));
          case "f-signal-panic" ->
              toWait(
                  spec, approval(flaky(calls, new AssertionError("signal handler"))), opts().retries(2).backoff(BACKOFF));
          case "f-wait-panic" ->
              toWait(
                  spec,
                  (meta, data) -> {
                    throw new IllegalStateException("wait function");
                  },
                  opts());
          case "f-late-failure" -> overlap(spec, keys, workflows, calls, true, d -> Transition.goTo("done", d));
          case "f-late-success" -> overlap(spec, keys, workflows, calls, false, d -> Transition.goTo("done", d));
          case "f-late-failure-active" ->
              overlap(spec, keys, workflows, calls, true, d -> Transition.sleep(Duration.ofHours(1), "done", d));
          case "f-step-timeout" ->
              spec.externalState(
                      "call",
                      c -> {
                        keys.add(c.attempt() + ":" + c.idempotencyKey());
                        boolean ignored = new CountDownLatch(1).await(10, TimeUnit.SECONDS);
                        return Transition.goTo("done", c.data());
                      },
                      opts().transitionsTo("done").stepTimeout(Duration.ofMillis(100)).retries(1).build())
                  .txState("done", WorkflowFailuresVectorTest::done, opts().terminal().build());
          default -> throw new IllegalArgumentException(name);
        });
  }

  private interface Shipped {
    Transition<PData> then(PData data);
  }

  private static PData plusOne(PData d) {
    return new PData(d.n() + 1);
  }

  private static Transition<PData> done(TxContext<PData> c) {
    return Transition.complete(new POut(true), c.data());
  }

  private static void effect(Connection conn, String run, String label) throws SQLException {
    try (PreparedStatement ps = conn.prepareStatement("INSERT INTO wf_effects (run_id, label) VALUES (?, ?)")) {
      ps.setString(1, run);
      ps.setString(2, label);
      ps.executeUpdate();
    }
  }

  /** The state a (n+1, to w) in front of the terminal wait state w. */
  private static WorkflowSpec<PIn, PData, POut> toWait(
      WorkflowSpec<PIn, PData, POut> spec, BiFunction<RunMeta, PData, WaitSpec<PData>> wait, StateOptions.Builder w) {
    return spec.txState("a", c -> Transition.goTo("w", plusOne(c.data())), opts().transitionsTo("w").build())
        .waitState("w", wait, w.terminal().build());
  }

  /** The wait on approval:k1 without a timeout, whose handler sets n+1 and completes {ok: approved}. */
  private static BiFunction<RunMeta, PData, WaitSpec<PData>> approval(Before before) {
    return (meta, data) ->
        WaitSpec.<PData>create()
            .onSignal(
                APPROVAL.forKey("k1"),
                (c, p) -> {
                  before.run(c);
                  return Transition.complete(new POut(p != null && p.approved()), plusOne(c.data()));
                });
  }

  /** Inserts the effect w; the first call then ends with {@code failure}. */
  private static Before flaky(AtomicInteger calls, Throwable failure) {
    return c -> {
      effect(c.tx().connection(), c.meta().id(), "w");
      if (calls.incrementAndGet() == 1) {
        switch (failure) {
          case Error e -> throw e;
          case Exception e -> throw e;
          default -> throw new IllegalArgumentException(failure);
        }
      }
    };
  }

  /**
   * The external state charge is delivered again before its first call returns: no lock is held
   * while an external handler runs, so the second call carries the run on, and the first then
   * answers too late, with a failure or a success.
   */
  private static WorkflowSpec<PIn, PData, POut> overlap(
      WorkflowSpec<PIn, PData, POut> spec,
      List<String> keys,
      AtomicReference<Workflows> workflows,
      AtomicInteger calls,
      boolean fails,
      Shipped shipped) {
    return spec.externalState(
            "charge",
            c -> {
              keys.add(c.attempt() + ":" + c.idempotencyKey());
              if (calls.incrementAndGet() == 1) {
                WorkflowDisposition nested =
                    workflows.get().deliver(c.context(), WorkflowDelivery.wake(c.meta().id(), 1));
                assertThat(nested).isEqualTo(WorkflowDisposition.ACK);
                if (fails) {
                  throw WorkflowExceptions.fatal("duplicate", "already charging");
                }
              }
              return Transition.goTo("ship", plusOne(c.data()));
            },
            opts().transitionsTo("ship").retries(3).backoff(BACKOFF).onPermanentFailure("refund").build())
        .txState(
            "ship",
            c -> {
              effect(c.tx().connection(), c.meta().id(), "ship");
              return shipped.then(c.data());
            },
            opts().transitionsTo("done").build())
        .txState("done", WorkflowFailuresVectorTest::done, opts().terminal().build())
        .txState(
            "refund", c -> Transition.complete(new POut(false), c.data()), opts().terminal().build());
  }

  // ---- the steps and the member only this vector has ----------------------------------------

  private static final Def OCCUPIER = occupier();

  private static Def occupier() {
    var kind = kindOf("occupier", "w").build();
    return new Def(
        kind,
        WorkflowSpec.define(kind, in -> new PData(0)).waitState("w", approval(NOTHING), opts().terminal().build()));
  }

  @Override
  List<Def> others() {
    return List.of(OCCUPIER);
  }

  @Override
  String setupSql() {
    return "CREATE TABLE wf_effects (run_id text NOT NULL, label text NOT NULL, n serial)";
  }

  @Override
  void step(String name, Rig rig) throws Exception {
    switch (name) {
      case "occupy" -> {
        String other = rig.starter().start(OCCUPIER.kind());
        rig.hidden().add(other);
        for (WorkflowTestPlatform.Job job : rig.platform().jobs()) {
          if (job.delivery().run().equals(other)) {
            var ignored = rig.deliver(job);
            rig.platform().drop(job);
          }
        }
      }
      case "redeliver" -> {
        // a new platform has every job of the outbox; those this run's platform still lists are open
        Set<String> open = new HashSet<>();
        rig.platform().jobs().forEach(j -> open.add(j.id()));
        var acknowledged =
            WorkflowTestPlatform.of(rig.workflows(), () -> T0).jobs().stream().filter(j -> !open.contains(j.id())).toList();
        rig.dispose(rig.deliver(acknowledged.getLast()));
      }
      default -> super.step(name, rig);
    }
  }

  @Override
  void complete(ObjectNode record, Connection conn, String runId) throws Exception {
    ArrayNode effects = JSON.createArrayNode();
    for (ObjectNode row : query(conn, "SELECT label FROM wf_effects WHERE run_id = ? ORDER BY n", runId)) {
      effects.add(row.get("label").asString());
    }
    record.set("effects", effects);
  }

  @Test
  void everyRunLeavesTheRecordOfTheVector(@TempDir Path dir) throws Exception {
    JsonNode vector = JsonVectors.read("workflows/failures.json");
    assertThat(vector.get("kinds").propertyNames()).containsExactlyInAnyOrderElementsOf(KINDS);
    assertThat(vector.get("runs").size()).isEqualTo(11);
    assertThat(differences(vector.get("runs"), dir))
        .as("differences from conformance/workflows/failures.json")
        .isEmpty();
  }
}
