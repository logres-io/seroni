package io.logres.seroni.workflow;

import org.jspecify.annotations.Nullable;

/**
 * How a run ends: what is stored on it, with its counts as they are after the ending's state row (if
 * a state's own outcome ended it) and before the SYSTEM row of an ending the engine decided.
 *
 * @param state the terminal state
 * @param output the output, for a completed run
 * @param data the state data the run ends with
 * @param errorCode the error code, for a failed run
 * @param errorMessage a fixed text that is safe for any reader, for a failed run
 * @param transitions the run's number of transitions
 * @param stateAttempts the attempts of the state it ended in
 * @param actor who asked for a cancel
 */
record RunEnding(
    RunState state,
    @Nullable String output,
    @Nullable String data,
    @Nullable String errorCode,
    @Nullable String errorMessage,
    int transitions,
    int stateAttempts,
    @Nullable String actor) {

  /** A state completed the run; its COMPLETED row is counted here. */
  static RunEnding completed(RunRow run, @Nullable String output, @Nullable String data) {
    return new RunEnding(
        RunState.COMPLETED, output, data, null, null, run.transitions() + 1, run.stateAttempts(), null);
  }

  /** A state answered that the run fails; its FAILED row is counted here. */
  static RunEnding failedByState(RunRow run, @Nullable String data, String code, String message) {
    return new RunEnding(
        RunState.FAILED, null, data, code, message, run.transitions() + 1, run.stateAttempts(), null);
  }

  /** The last attempt of a state failed; its FAILED row is counted here. */
  static RunEnding attemptsUsedUp(RunRow run, int attempts, String code, String message) {
    return new RunEnding(
        RunState.FAILED, null, run.dataJson(), code, message, run.transitions() + 1, attempts, null);
  }

  /** The engine cannot go on with the run, or its time or its transitions are used up. */
  static RunEnding failedByEngine(RunRow run, String code, String message) {
    return new RunEnding(
        RunState.FAILED, null, run.dataJson(), code, message, run.transitions(), run.stateAttempts(), null);
  }

  /** The run was cancelled. The reason is stored in {@code cancel_reason} only. */
  static RunEnding cancelled(RunRow run) {
    return new RunEnding(
        RunState.CANCELLED,
        null,
        run.dataJson(),
        null,
        null,
        run.transitions(),
        run.stateAttempts(),
        run.cancelRequestedBy());
  }

  /**
   * Whether the ending leaves a counted SYSTEM row in the ledger: a cancel, and a run past its
   * deadline or its maximum number of transitions. No state's own execution failed, so such a run
   * has no {@code error_step}.
   */
  boolean bySystem() {
    return state == RunState.CANCELLED
        || Workflows.CODE_TIMED_OUT.equals(errorCode)
        || Workflows.CODE_MAX_TRANSITIONS.equals(errorCode);
  }
}
