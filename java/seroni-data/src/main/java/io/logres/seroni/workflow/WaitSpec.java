package io.logres.seroni.workflow;

import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.function.UnaryOperator;
import org.jspecify.annotations.Nullable;

/**
 * Specification returned by a {@code waitState} declaring which typed signals can wake the run, an
 * optional timeout transition, and whether the run keeps the wait's tokens after it ends ({@link
 * #keepTokens()}; by default they are released).
 *
 * @param <D> workflow state data type
 */
public final class WaitSpec<D> {

  /** Signal handler invoked inside a transaction when a matching token is delivered. */
  @FunctionalInterface
  public interface SignalHandler<D, T> {
    Transition<D> handle(SignalContext<D> ctx, @Nullable T payload) throws Exception;
  }

  record Branch<D, T>(
      TokenRef<T> token,
      WaitMeta meta,
      SignalHandler<D, T> handler) {}

  private final List<Branch<D, ?>> branches = new ArrayList<>();
  private @Nullable Duration timeoutAfter;
  private @Nullable Instant timeoutAt;
  private @Nullable StateName timeoutTarget;
  private @Nullable UnaryOperator<D> timeoutUpdater;
  private boolean keepTokens;

  private WaitSpec() {}

  /** Creates an empty wait specification. */
  public static <D> WaitSpec<D> create() {
    return new WaitSpec<>();
  }

  /** Registers a typed signal branch with empty metadata. */
  public <T> WaitSpec<D> onSignal(TokenRef<T> token, SignalHandler<D, T> handler) {
    return onSignal(token, handler, WaitMeta.EMPTY);
  }

  /** Registers a typed signal branch with optional business-inbox metadata. */
  public <T> WaitSpec<D> onSignal(TokenRef<T> token, SignalHandler<D, T> handler, WaitMeta meta) {
    branches.add(
        new Branch<>(
            Objects.requireNonNull(token, "token"),
            Objects.requireNonNull(meta, "meta"),
            Objects.requireNonNull(handler, "handler")));
    return this;
  }

  /** Transitions to {@code target} if no signal arrives within {@code delay}. */
  public WaitSpec<D> withTimeout(Duration delay, String target) {
    return withTimeout(delay, StateName.of(target), null);
  }

  /** Transitions to {@code target} with updated state data if no signal arrives within {@code delay}. */
  public WaitSpec<D> withTimeout(Duration delay, String target, @Nullable UnaryOperator<D> updater) {
    return withTimeout(delay, StateName.of(target), updater);
  }

  /** Transitions to {@code target} with optional data update if no signal arrives within {@code delay}. */
  public WaitSpec<D> withTimeout(
      Duration delay, StateName target, @Nullable UnaryOperator<D> updater) {
    Objects.requireNonNull(delay, "delay");
    if (delay.isNegative()) {
      throw new IllegalArgumentException("wait timeout must not be negative");
    }
    this.timeoutAfter = delay;
    this.timeoutAt = null;
    this.timeoutTarget = Objects.requireNonNull(target, "target");
    this.timeoutUpdater = updater;
    return this;
  }

  /** Transitions to {@code target} if no signal arrives before {@code deadline}. */
  public WaitSpec<D> withTimeoutAt(
      Instant deadline, StateName target, @Nullable UnaryOperator<D> updater) {
    this.timeoutAt = Objects.requireNonNull(deadline, "deadline");
    this.timeoutAfter = null;
    this.timeoutTarget = Objects.requireNonNull(target, "target");
    this.timeoutUpdater = updater;
    return this;
  }

  /**
   * Keeps this wait's tokens with the run after the wait ends, until the run ends.
   *
   * <p>By default a token belongs to its wait: when the wait ends (a signal taken, or its timeout)
   * every token of the wait is released and every other signal still stored for those tokens is
   * discarded, so a stale or repeated decision can never answer a later wait (a duplicate "approve"
   * from round one must not approve round two after "request changes"). A later resume for a
   * released token finds no owner.
   *
   * <p>Declare {@code keepTokens()} when the same question comes back in a loop, such as an
   * approval that escalates and returns to this wait: the run keeps the tokens (not waiting), a
   * signal sent between visits is stored (accepted under {@code requireActive}) and taken the next
   * time the run waits on the token. The option applies to every token of the wait, whichever
   * branch won.
   */
  public WaitSpec<D> keepTokens() {
    this.keepTokens = true;
    return this;
  }

  List<Branch<D, ?>> branches() {
    return branches;
  }

  boolean keepsTokens() {
    return keepTokens;
  }

  @Nullable Duration timeoutAfter() {
    return timeoutAfter;
  }

  @Nullable Instant timeoutAt() {
    return timeoutAt;
  }

  @Nullable StateName timeoutTarget() {
    return timeoutTarget;
  }

  @Nullable UnaryOperator<D> timeoutUpdater() {
    return timeoutUpdater;
  }
}
