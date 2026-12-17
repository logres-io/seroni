package io.logres.seroni.http.concurrency;

import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.http.DrainSignal;
import io.logres.seroni.metrics.Gauge;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.locks.ReentrantLock;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * A number of permits and a first-in first-out queue of requests waiting for one (resilience
 * contract, section 2). Built in code with a name and a {@link ConcurrencyPolicy} and held by the
 * application; one limiter may guard many routes, which then share its permits. Thread-safe.
 *
 * <pre>{@code
 * ConcurrencyLimiter api = ConcurrencyLimiter.create("api", ConcurrencyPolicy.of(200));
 * routes.use(ConcurrencyLimit.by(api).metrics(app.get(Metrics.class)).build());
 * }</pre>
 *
 * <p>Waiting blocks the calling (virtual) thread. A permit is handed straight to the oldest
 * waiter when one is released, so a newcomer can never overtake the queue.
 */
public final class ConcurrencyLimiter {

  private static final Logger LOG = LoggerFactory.getLogger(ConcurrencyLimiter.class);
  private static final Pattern NAME = Pattern.compile("[a-z][a-z0-9_-]{0,62}");
  private static final long WARN_EVERY_NANOS = Duration.ofMinutes(1).toNanos();

  /** Why a request did not run. */
  enum Reason {
    QUEUE_FULL("queue_full"),
    WAIT_TIMEOUT("wait_timeout"),
    PER_KEY("per_key"),
    CANCELED("canceled");

    final String label;

    Reason(String label) {
      this.label = label;
    }
  }

  /** How an {@link #acquire} ended. */
  enum Outcome {
    /** The caller holds a permit and must {@link #release()} it. */
    RAN,
    QUEUE_FULL,
    WAIT_TIMEOUT,
    /** The waiting thread was interrupted. */
    CANCELED,
    /** The server began to drain while the request waited. */
    DRAINED
  }

  /**
   * The result of asking for a permit.
   *
   * @param outcome how it ended
   * @param queued whether the request had to wait, whatever came of it
   * @param waitedNanos how long it waited; 0 when it did not queue
   */
  record Acquisition(Outcome outcome, boolean queued, long waitedNanos) {}

  /** A queued request: an intrusive doubly linked node, completed once with how its wait ended. */
  private static final class Waiter {
    final CompletableFuture<Outcome> done = new CompletableFuture<>();
    @Nullable Waiter prev;
    @Nullable Waiter next;
    boolean linked;
  }

  private final String name;
  private final ConcurrencyPolicy policy;
  private final MonotonicClock clock;

  private final ReentrantLock lock = new ReentrantLock();
  private int running;
  private int queued;
  private @Nullable Waiter head;
  private @Nullable Waiter tail;
  private final List<Gauges> gauges = new ArrayList<>();

  private final ReentrantLock warnLock = new ReentrantLock();
  private boolean warned;
  private long lastWarn;
  private final int[] sinceWarn = new int[Reason.values().length];

  private record Gauges(Gauge.Series inFlight, Gauge.Series queued) {}

  private ConcurrencyLimiter(String name, ConcurrencyPolicy policy, MonotonicClock clock) {
    this.name = name;
    this.policy = policy;
    this.clock = clock;
  }

  /**
   * Builds a limiter.
   *
   * @param name {@code [a-z][a-z0-9_-]*}, at most 63 characters; labels the metrics
   * @param policy the numbers
   * @return the limiter
   * @throws IllegalArgumentException for a bad name
   */
  public static ConcurrencyLimiter create(String name, ConcurrencyPolicy policy) {
    return create(name, policy, MonotonicClock.system());
  }

  /**
   * Builds a limiter that reads waits and the once-a-minute warning from a given clock (tests).
   *
   * @param name {@code [a-z][a-z0-9_-]*}, at most 63 characters
   * @param policy the numbers
   * @param clock a monotonic clock
   * @return the limiter
   * @throws IllegalArgumentException for a bad name
   */
  public static ConcurrencyLimiter create(String name, ConcurrencyPolicy policy, MonotonicClock clock) {
    if (!NAME.matcher(name).matches()) {
      throw new IllegalArgumentException(
          "a concurrency limiter name must match [a-z][a-z0-9_-]* (at most 63 characters): '" + name + "'");
    }
    return new ConcurrencyLimiter(name, policy, clock);
  }

  /**
   * The name, the value of the {@code limiter} label of its metrics.
   *
   * @return the name
   */
  public String name() {
    return name;
  }

  /**
   * The policy.
   *
   * @return the policy
   */
  public ConcurrencyPolicy policy() {
    return policy;
  }

  /**
   * Requests holding a permit now.
   *
   * @return the count
   */
  public int inFlight() {
    lock.lock();
    try {
      return running;
    } finally {
      lock.unlock();
    }
  }

  /**
   * Requests waiting for a permit now.
   *
   * @return the count
   */
  public int queued() {
    lock.lock();
    try {
      return queued;
    } finally {
      lock.unlock();
    }
  }

  MonotonicClock clock() {
    return clock;
  }

  /** Adds the gauge series a middleware registered and gives them the current counts. */
  void attach(Gauge.Series inFlight, Gauge.Series queued) {
    lock.lock();
    try {
      gauges.add(new Gauges(inFlight, queued));
      publish();
    } finally {
      lock.unlock();
    }
  }

  /**
   * Takes a permit for a request, blocking while it waits in the queue. On {@link Outcome#RAN} the
   * caller must call {@link #release()}.
   */
  Acquisition acquire(DrainSignal drain) {
    Waiter w;
    lock.lock();
    try {
      if (running < policy.maxConcurrent() && queued == 0) {
        running++;
        publish();
        return new Acquisition(Outcome.RAN, false, 0);
      }
      if (queued >= policy.maxQueued()) {
        return new Acquisition(Outcome.QUEUE_FULL, false, 0);
      }
      w = new Waiter();
      link(w);
      publish();
    } finally {
      lock.unlock();
    }
    long start = clock.nanos();
    DrainSignal.Subscription subscription = drain.onBegin(() -> w.done.complete(Outcome.DRAINED));
    boolean interrupted = false;
    try {
      try {
        w.done.get(policy.maxWait().toNanos(), TimeUnit.NANOSECONDS);
      } catch (TimeoutException e) {
        w.done.complete(Outcome.WAIT_TIMEOUT);
      } catch (InterruptedException e) {
        interrupted = true;
        w.done.complete(Outcome.CANCELED);
      } catch (ExecutionException e) {
        w.done.complete(Outcome.CANCELED); // never: the future is only completed normally
      }
    } finally {
      subscription.cancel();
    }
    Outcome result = w.done.join(); // completed: by the permit hand-off, or just now by this thread
    if (result != Outcome.RAN) {
      lock.lock();
      try {
        if (w.linked) {
          unlink(w);
          publish();
        }
      } finally {
        lock.unlock();
      }
    }
    if (interrupted) {
      Thread.currentThread().interrupt();
    }
    return new Acquisition(result, true, clock.nanos() - start);
  }

  /** Gives a permit back: to the oldest waiter when there is one, else to the pool. */
  void release() {
    lock.lock();
    try {
      Waiter w = head;
      while (w != null) {
        unlink(w);
        if (w.done.complete(Outcome.RAN)) {
          publish();
          return; // the permit passed on with its count unchanged
        }
        w = head; // that waiter had just given up; the next one is offered the permit
      }
      running--;
      publish();
    } finally {
      lock.unlock();
    }
  }

  // link, unlink and publish run under the lock

  private void link(Waiter w) {
    w.prev = tail;
    w.next = null;
    if (tail != null) {
      tail.next = w;
    } else {
      head = w;
    }
    tail = w;
    w.linked = true;
    queued++;
  }

  private void unlink(Waiter w) {
    Waiter p = w.prev;
    Waiter n = w.next;
    if (p != null) {
      p.next = n;
    } else {
      head = n;
    }
    if (n != null) {
      n.prev = p;
    } else {
      tail = p;
    }
    w.prev = null;
    w.next = null;
    w.linked = false;
    queued--;
  }

  private void publish() {
    for (Gauges g : gauges) {
      g.inFlight().set(running);
      g.queued().set(queued);
    }
  }

  /**
   * Counts a refusal and warns when the limiter starts refusing and then at most once a minute,
   * with the counts since the last warning (resilience contract, section 2.6).
   *
   * @return whether this refusal logged the warning
   */
  boolean refused(Reason reason) {
    int total;
    int[] counts;
    warnLock.lock();
    try {
      sinceWarn[reason.ordinal()]++;
      long now = clock.nanos();
      if (warned && now - lastWarn < WARN_EVERY_NANOS) {
        return false;
      }
      warned = true;
      lastWarn = now;
      counts = sinceWarn.clone();
      java.util.Arrays.fill(sinceWarn, 0);
    } finally {
      warnLock.unlock();
    }
    total = counts[Reason.QUEUE_FULL.ordinal()] + counts[Reason.WAIT_TIMEOUT.ordinal()] + counts[Reason.PER_KEY.ordinal()];
    LOG.warn(
        "concurrency limiter {} is refusing requests: {} since the last warning (queue full {}, wait timeout {}, per key {}); max concurrent {}, max queued {}",
        name,
        total,
        counts[Reason.QUEUE_FULL.ordinal()],
        counts[Reason.WAIT_TIMEOUT.ordinal()],
        counts[Reason.PER_KEY.ordinal()],
        policy.maxConcurrent(),
        policy.maxQueued());
    return true;
  }

  @Override
  public String toString() {
    return "ConcurrencyLimiter[" + name + " " + policy.maxConcurrent() + "+" + policy.maxQueued() + "]";
  }
}
