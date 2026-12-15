package io.logres.seroni.httpclient;

import io.logres.seroni.httpclient.CircuitBreakerPolicy.Outcome;
import java.time.Duration;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.LongSupplier;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The circuit breaker state machine of one service (resilience contract, sections 1.1 and 1.3).
 * Time is the client's monotonic clock. Each state change increments a generation; a permit
 * carries the generation it was issued in. The observer is told outside the lock.
 */
final class CircuitBreaker {

  private static final Logger LOG = LoggerFactory.getLogger(CircuitBreaker.class);

  /** Taken before an attempt, given back with its outcome. */
  record Permit(long generation, boolean probe) {}

  /** What {@link #acquire()} decides. */
  sealed interface Admission {}

  /** The attempt may go ahead; hand the permit back to {@link #record}. */
  record Admitted(Permit permit) implements Admission {}

  /**
   * The attempt is refused.
   *
   * @param retryAfter the wait until the next probe, known while OPEN, null while HALF_OPEN with
   *     every probe slot taken
   */
  record Refused(@Nullable Duration retryAfter) implements Admission {}

  private record Entry(long at, boolean failure) {}

  private final String service;
  private final CircuitBreakerPolicy policy;
  private final LongSupplier nanos;
  private final CircuitObserver observer;
  private final long windowAgeNanos;

  private final ReentrantLock lock = new ReentrantLock();
  private CircuitState state = CircuitState.CLOSED;
  private long generation;
  private long openUntil;
  private int opens;
  private int probes;
  private int successes;
  private final ArrayDeque<Entry> window = new ArrayDeque<>();

  CircuitBreaker(String service, CircuitBreakerPolicy policy, LongSupplier nanos, CircuitObserver observer) {
    this.service = service;
    this.policy = policy;
    this.nanos = nanos;
    this.observer = observer;
    this.windowAgeNanos = policy.windowAge().toNanos();
  }

  /** Asks to make an attempt: a permit, or a refusal. */
  Admission acquire() {
    List<CircuitChange> changes = new ArrayList<>(1);
    Admission result;
    lock.lock();
    try {
      long now = nanos.getAsLong();
      if (state == CircuitState.OPEN && now - openUntil >= 0) {
        changes.add(transition(CircuitState.HALF_OPEN));
      }
      result =
          switch (state) {
            case CLOSED -> new Admitted(new Permit(generation, false));
            case OPEN -> new Refused(Duration.ofNanos(openUntil - now));
            case HALF_OPEN -> {
              if (probes < policy.halfOpenProbes()) {
                probes++;
                yield new Admitted(new Permit(generation, true));
              }
              yield new Refused(null);
            }
          };
    } finally {
      lock.unlock();
    }
    tell(changes);
    if (result instanceof Refused) {
      try {
        observer.refused(service);
      } catch (RuntimeException e) {
        LOG.warn("the circuit observer of {} failed", service, e);
      }
    }
    return result;
  }

  /** Tells the outcome of an admitted attempt. */
  void record(Permit permit, Outcome outcome) {
    List<CircuitChange> changes = new ArrayList<>(1);
    lock.lock();
    try {
      long now = nanos.getAsLong();
      if (permit.generation() != generation) {
        // an earlier generation: ignored (its probe slot, if any, was cleared with the state)
      } else if (permit.probe() && state == CircuitState.HALF_OPEN) {
        probes--;
        switch (outcome) {
          case SUCCESS -> {
            successes++;
            if (successes >= policy.successesToClose()) {
              changes.add(close());
            }
          }
          case FAILURE -> changes.add(open(now, 0, 0));
          case NEUTRAL -> {
            // the slot is released, nothing else
          }
        }
      } else if (!permit.probe() && state == CircuitState.CLOSED && outcome != Outcome.NEUTRAL) {
        window.addLast(new Entry(now, outcome == Outcome.FAILURE));
        while (window.size() > policy.windowSize()) {
          window.removeFirst();
        }
        if (outcome == Outcome.FAILURE) {
          int count = 0;
          int failures = 0;
          for (Entry e : window) {
            if (now - e.at() < windowAgeNanos) {
              count++;
              if (e.failure()) {
                failures++;
              }
            }
          }
          if (count >= policy.minimumAttempts()
              && (long) failures * 100 >= (long) policy.failureRateThreshold() * count) {
            changes.add(open(now, count, failures));
          }
        }
      }
    } finally {
      lock.unlock();
    }
    tell(changes);
  }

  CircuitState state() {
    lock.lock();
    try {
      return state;
    } finally {
      lock.unlock();
    }
  }

  void reset() {
    CircuitChange change = null;
    lock.lock();
    try {
      CircuitState from = state;
      opens = 0;
      window.clear();
      openUntil = 0;
      CircuitChange c = transition(CircuitState.CLOSED);
      if (from != CircuitState.CLOSED) {
        change = new CircuitChange(c.service(), c.from(), c.to(), 0, 0, Duration.ZERO, true);
      }
    } finally {
      lock.unlock();
    }
    if (change != null) {
      tell(List.of(change));
    }
  }

  // open, close and transition run under the lock

  private CircuitChange open(long now, int attempts, int failures) {
    opens++;
    long d = policy.openDuration().toNanos();
    long max = policy.maxOpenDuration().toNanos();
    for (int i = 1; i < opens && d < max; i++) {
      d *= 2;
    }
    d = Math.min(d, max);
    openUntil = now + d;
    window.clear();
    CircuitChange c = transition(CircuitState.OPEN);
    return new CircuitChange(service, c.from(), c.to(), attempts, failures, Duration.ofNanos(d), false);
  }

  private CircuitChange close() {
    opens = 0;
    window.clear();
    return transition(CircuitState.CLOSED);
  }

  private CircuitChange transition(CircuitState to) {
    CircuitChange c = new CircuitChange(service, state, to, 0, 0, Duration.ZERO, false);
    state = to;
    generation++;
    probes = 0;
    successes = 0;
    return c;
  }

  private void tell(List<CircuitChange> changes) {
    for (CircuitChange c : changes) {
      try {
        observer.changed(c);
      } catch (RuntimeException e) {
        LOG.warn("the circuit observer of {} failed", service, e);
      }
    }
  }
}
