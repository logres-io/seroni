package io.logres.seroni.workflow;

import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import java.time.Duration;
import org.jspecify.annotations.Nullable;

/** The engine's metrics; none in a function, which has no registry. */
record WorkflowMetrics(
    @Nullable Counter started,
    @Nullable Counter finished,
    @Nullable Counter repaired,
    @Nullable Timer states) {

  static final WorkflowMetrics NONE = new WorkflowMetrics(null, null, null, null);

  static WorkflowMetrics of(Metrics metrics) {
    return new WorkflowMetrics(
        metrics.counter("fw_workflow_started_total", "Workflow runs started.", "workflow"),
        metrics.counter(
            "fw_workflow_finished_total", "Workflow runs terminated.", "workflow", "state"),
        metrics.counter(
            "fw_workflow_repaired_total", "Workflow runs repaired after missed wake.", "workflow"),
        metrics.timer(
            "fw_workflow_state_duration_seconds",
            "Workflow state execution duration.",
            "workflow",
            "state"));
  }

  void runStarted(String workflow) {
    if (started != null) {
      started.labels(workflow).inc();
    }
  }

  void runFinished(String workflow, RunState state) {
    if (finished != null) {
      finished.labels(workflow, state.name()).inc();
    }
  }

  void runRepaired(String workflow) {
    if (repaired != null) {
      repaired.labels(workflow).inc();
    }
  }

  void stateRan(String workflow, StateName state, Duration took) {
    if (states != null) {
      states.labels(workflow, state.value()).record(took);
    }
  }
}
