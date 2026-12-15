package io.logres.seroni.workflow;

/** Execution kind of a declared state in a workflow state machine. */
public enum StateKind {
  /** Runs inside the workflow engine's PostgreSQL transaction with direct {@code Tx} access. */
  TX,
  /** Runs outside any database transaction for HTTP calls or external side effects. */
  EXTERNAL,
  /** Parks the run waiting for one or more typed signals and/or an optional timeout. */
  WAIT
}
