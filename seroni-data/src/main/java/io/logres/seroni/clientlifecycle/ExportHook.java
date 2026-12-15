package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.Context;

/**
 * A hook of the export (contract section 9.2): one bounded step that writes files with {@link
 * ExportFiles#write}.
 *
 * @param <C> the hook's checkpoint
 */
@FunctionalInterface
public interface ExportHook<C> {

  /**
   * Takes one step.
   *
   * @param cx the Context of the client concerned, acting as the application's service principal
   * @param step the row, the transaction and the checkpoint
   * @param files the writer of the export's files
   * @return the outcome
   * @throws Exception a failure that may pass: the step is tried again
   */
  HookOutcome<C> run(Context cx, HookStep<C> step, ExportFiles files) throws Exception;
}
