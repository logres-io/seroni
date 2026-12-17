package io.logres.seroni.clientlifecycle;

import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * What a hook's step decided, made by {@link HookStep#continueWith}, {@link HookStep#done} or {@link
 * HookStep#fail}.
 *
 * @param <C> the hook's checkpoint
 */
public sealed interface HookOutcome<C> {

  /**
   * There is more to do.
   *
   * @param <C> the hook's checkpoint
   * @param checkpoint where the hook's next step starts
   */
  record Continue<C>(C checkpoint) implements HookOutcome<C> {}

  /**
   * The hook's work is done.
   *
   * @param <C> the hook's checkpoint
   * @param count what it counted (a purge hook: the rows it deleted)
   * @param kept on a purge hook, rows kept because the law says they must be kept
   * @param basis a label for that basis (such as {@code invoices-7y}), or null
   * @param until until when they are kept, or null
   * @param remaining on a purge hook, how many of the client's rows it counted after deleting
   */
  record Done<C>(long count, long kept, @Nullable String basis, @Nullable Instant until, long remaining) implements HookOutcome<C> {

    /**
     * Records, on a purge hook's outcome, rows the hook kept because the law says they must be kept:
     * how many, a label for the basis and until when. The proof records them. Any other hook that
     * returns it fails the run.
     *
     * @param value how many rows were kept
     * @param basisValue the label of the basis
     * @param untilValue until when
     * @return the outcome
     */
    public Done<C> kept(long value, String basisValue, Instant untilValue) {
      return new Done<>(count, value, basisValue, untilValue, remaining);
    }

    /**
     * Records, on a purge hook's outcome, how many of the client's rows the hook counted after
     * deleting. A count above what it kept fails the run: the purge is not complete.
     *
     * @param value the count
     * @return the outcome
     */
    public Done<C> remaining(long value) {
      return new Done<>(count, kept, basis, until, value);
    }
  }

  /**
   * The transition fails for good.
   *
   * @param <C> the hook's checkpoint
   * @param code an {@code UPPER_SNAKE} code, recorded on the client's row and in the metrics
   * @param message the message, which stays on the long run; no customer data
   */
  record Fail<C>(String code, String message) implements HookOutcome<C> {}
}
