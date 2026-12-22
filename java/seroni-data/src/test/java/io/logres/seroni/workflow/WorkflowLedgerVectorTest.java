package io.logres.seroni.workflow;

import static org.assertj.core.api.Assertions.assertThat;

import io.logres.seroni.conformance.JsonVectors;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.Function;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.JsonNode;

/**
 * {@code conformance/workflows/ledger.json}: the record a workflow run leaves, for fourteen small
 * runs (the run's row, its ledger rows, the wake jobs, the {@code workflow.changed} pushes, the
 * {@code run:ended} event, the delivery answers and the external state's key per attempt). The
 * kinds are defined here as the vector's {@code kinds} say; the reference is Go's
 * {@code go/workflow/ledger_vector_test.go}.
 */
class WorkflowLedgerVectorTest extends WorkflowRunVector {

  @Override
  Def define(String name, List<String> keys, AtomicReference<Workflows> workflows) {
    switch (name) {
      case "p-tx" -> {
        var kind = kindOf(name, "a").stages(new Stage("prep", "Preparing"), new Stage("done", "Done")).build();
        return new Def(
            kind,
            WorkflowSpec.define(kind, in -> new PData(0))
                .txState("a", c -> Transition.goTo("b", new PData(c.data().n() + 1)), opts().transitionsTo("b").stage("prep").build())
                .txState("b", c -> Transition.complete(new POut(true), new PData(c.data().n() + 1)), opts().terminal().stage("done").build()));
      }
      case "p-ext-once" -> {
        return external(name, 3, false, a -> a == 1 ? new RuntimeException("flaky") : null, keys);
      }
      case "p-exhausted" -> {
        return external(name, 2, false, a -> new RuntimeException("boom"), keys);
      }
      case "p-exhausted-target" -> {
        return external(name, 2, true, a -> new RuntimeException("boom"), keys);
      }
      case "p-fatal" -> {
        return external(name, 3, false, a -> WorkflowExceptions.fatal("card_declined", "declined"), keys);
      }
      case "p-fatal-target" -> {
        return external(name, 3, true, a -> WorkflowExceptions.fatal("card_declined", "declined"), keys);
      }
      case "p-sleep", "p-deadline" -> {
        boolean deadline = name.equals("p-deadline");
        var b = kindOf(name, "a");
        if (deadline) {
          b.timeLimit(Duration.ofHours(1));
        }
        var kind = b.build();
        Duration nap = Duration.ofHours(deadline ? 2 : 1);
        return new Def(
            kind,
            WorkflowSpec.define(kind, in -> new PData(0))
                .txState("a", c -> Transition.sleep(nap, "b", new PData(c.data().n() + 1)), opts().transitionsTo("b").build())
                .txState("b", c -> Transition.complete(new POut(true), new PData(c.data().n() + 1)), opts().terminal().build()));
      }
      case "p-wait" -> {
        var kind = kindOf(name, "a").build();
        return new Def(
            kind,
            WorkflowSpec.define(kind, in -> new PData(0))
                .txState("a", c -> Transition.goTo("w", new PData(c.data().n() + 1)), opts().transitionsTo("w").build())
                .waitState(
                    "w",
                    (meta, data) ->
                        WaitSpec.<PData>create()
                            .onSignal(
                                APPROVAL.forKey("k1"),
                                (sc, p) -> Transition.complete(new POut(p != null && p.approved()), new PData(sc.data().n() + 1)),
                                WaitMeta.forRole("r", "L"))
                            .withTimeout(Duration.ofHours(1), "late", d -> d),
                    opts().timeoutTarget("late").terminal().build())
                .txState("late", c -> Transition.complete(new POut(false, true), new PData(c.data().n() + 1)), opts().terminal().build()));
      }
      case "p-loop" -> {
        var kind = kindOf(name, "a").maxTransitions(3).build();
        return new Def(
            kind,
            WorkflowSpec.define(kind, in -> new PData(0))
                .txState("a", c -> Transition.goTo("b", new PData(c.data().n() + 1)), opts().transitionsTo("b").build())
                .txState("b", c -> Transition.goTo("a", new PData(c.data().n() + 1)), opts().transitionsTo("a").build()));
      }
      default -> throw new IllegalArgumentException(name);
    }
  }

  private static Def external(String name, int retries, boolean target, Function<Integer, RuntimeException> behave, List<String> keys) {
    var kind = kindOf(name, "call").build();
    StateOptions.Builder o = opts().transitionsTo("done").retries(retries).backoff(Duration.ofSeconds(10));
    if (target) {
      o.onPermanentFailure("refund");
    }
    WorkflowSpec<PIn, PData, POut> spec =
        WorkflowSpec.define(kind, in -> new PData(0))
            .externalState(
                "call",
                c -> {
                  keys.add(c.attempt() + ":" + c.idempotencyKey());
                  RuntimeException failure = behave.apply(c.attempt());
                  if (failure != null) {
                    throw failure;
                  }
                  return Transition.goTo("done", new PData(c.data().n() + 1));
                },
                o.build())
            .txState("done", c -> Transition.complete(new POut(true), c.data()), opts().terminal().build());
    if (target) {
      spec = spec.txState("refund", c -> Transition.complete(new POut(false), c.data()), opts().terminal().build());
    }
    return new Def(kind, spec);
  }

  @Test
  void everyRunLeavesTheRecordOfTheVector(@TempDir Path dir) throws Exception {
    JsonNode runs = JsonVectors.read("workflows/ledger.json").get("runs");
    assertThat(runs.size()).isEqualTo(14);
    assertThat(differences(runs, dir)).as("differences from conformance/workflows/ledger.json").isEmpty();
  }
}
