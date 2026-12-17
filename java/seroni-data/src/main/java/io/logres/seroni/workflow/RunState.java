package io.logres.seroni.workflow;

/** Lifecycle state of a workflow run. */
public enum RunState {
  QUEUED,
  RUNNING,
  SLEEPING,
  WAITING,
  RETRYING,
  COMPLETED,
  FAILED,
  CANCELLED;

  /** Returns true when the run has reached a final state and can no longer advance on its own. */
  public boolean isTerminal() {
    return this == COMPLETED || this == FAILED || this == CANCELLED;
  }

  /** Returns true while the run still holds unique/wait keys and counts against active limits. */
  public boolean isActive() {
    return !isTerminal();
  }
}
