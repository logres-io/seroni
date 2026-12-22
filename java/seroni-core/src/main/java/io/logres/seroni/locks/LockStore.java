package io.logres.seroni.locks;

import com.google.errorprone.annotations.CheckReturnValue;

import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.trace.Attr;
import io.logres.seroni.trace.Kind;
import io.logres.seroni.trace.Span;
import io.logres.seroni.trace.Trace;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.HexFormat;
import java.util.OptionalLong;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Supplier;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * One named lock instance: the user-facing API, built once on top of a {@link LockDriver}.
 *
 * <p>Handles argument limits, owner tokens, local deadlines, waiting with backoff and
 * {@link #withLock}. Thread-safe.
 */
public final class LockStore {

  private static final Logger LOG = LoggerFactory.getLogger(LockStore.class);

  static final Duration MIN_LEASE = Duration.ofMillis(100);
  static final Duration MAX_LEASE = Duration.ofHours(24);
  static final Duration MAX_WAIT = Duration.ofHours(24);

  private static final long BACKOFF_START_MS = 10;
  private static final long BACKOFF_MAX_MS = 250;
  private static final long REFRESH_RETRY_MAX_MS = 250;
  private static final long RELEASE_WAIT_MAX_NANOS = Duration.ofSeconds(5).toNanos();

  private final LockDriver driver;
  private final MonotonicClock clock;
  private final SecureRandom random = new SecureRandom();
  private final AtomicInteger activeRefreshers = new AtomicInteger();

  /**
   * Creates a store over a driver.
   *
   * @param driver the driver
   * @param clock the monotonic clock for local deadlines and waiting; should be the one the
   *     driver uses for expiry when the driver expires on a local clock (the memory driver)
   */
  public LockStore(LockDriver driver, MonotonicClock clock) {
    this.driver = driver;
    this.clock = clock;
  }

  long nanos() {
    return clock.nanos();
  }

  /**
   * The number of {@code withLock} refresher threads currently running. Zero whenever no
   * {@code withLock} call is in progress; exposed so tests can prove none leak.
   *
   * @return the count
   */
  public int activeRefreshers() {
    return activeRefreshers.get();
  }

  // ---- acquire -----------------------------------------------------------------------------

  /**
   * Tries once to take the lock.
   *
   * @param key what to lock
   * @param lease how long to hold it, 100 ms to 24 h
   * @return {@link AcquireResult.Acquired} or {@link AcquireResult.Busy}
   * @throws IllegalArgumentException when the lease length is out of range
   * @throws LockStoreUnavailableException on infrastructure failure
   */
  @CheckReturnValue
  public AcquireResult tryAcquire(LockKey key, Duration lease) {
    long leaseMillis = leaseMillis(lease);
    String owner = newOwnerToken();
    long sentAt = clock.nanos();
    OptionalLong fence = driver.tryAcquire(key.stored(), owner, leaseMillis);
    if (fence.isEmpty()) {
      return new AcquireResult.Busy();
    }
    return new AcquireResult.Acquired(
        new LeaseValue(key, owner, fence.getAsLong(), sentAt + millisToNanos(leaseMillis), this));
  }

  /**
   * Takes the lock, retrying with backoff (10 ms doubling to 250 ms, with jitter) until it is
   * acquired or the wait is used up.
   *
   * @param key what to lock
   * @param lease how long to hold it, 100 ms to 24 h
   * @param maxWait how long to keep trying, zero to 24 h
   * @return {@link AcquireResult.Acquired}, or {@link AcquireResult.Busy} when the wait ran out
   * @throws InterruptedException when the calling thread is interrupted
   * @throws IllegalArgumentException when the lease length or the wait is out of range
   * @throws LockStoreUnavailableException on infrastructure failure
   */
  @CheckReturnValue
  public AcquireResult acquire(LockKey key, Duration lease, Duration maxWait)
      throws InterruptedException {
    leaseMillis(lease);
    checkMaxWait(maxWait);
    return retryTry(key, maxWait, () -> tryAcquire(key, lease));
  }

  private static void checkMaxWait(Duration maxWait) {
    if (maxWait.isNegative() || maxWait.compareTo(MAX_WAIT) > 0) {
      throw new IllegalArgumentException("maxWait must be from zero to 24h: " + maxWait);
    }
  }

  /**
   * Repeats a try with the locks backoff (10 ms doubling to 250 ms, with jitter) until it
   * acquires or the wait is used up (then the last {@link AcquireResult.Busy}). Shared by
   * {@link #acquire} and {@link #acquireFunnel}.
   *
   * <p>An acquire that has to wait is a span, {@code lock service} or {@code lock client}, from
   * its first refusal to its end, with the key's name as {@code fw.lock.key} (tracing contract,
   * section 6.1); one that gets the key at once makes none.
   */
  private AcquireResult retryTry(LockKey key, Duration maxWait, Supplier<AcquireResult> attempt)
      throws InterruptedException {
    long startedAt = clock.nanos();
    long waitNanos = maxWait.toNanos();
    long backoffMs = BACKOFF_START_MS;
    Span wait = Span.none(); // does nothing until the acquire waits
    try {
      while (true) {
        if (Thread.interrupted()) {
          throw new InterruptedException();
        }
        AcquireResult result;
        try {
          result = attempt.get();
        } catch (LockStoreUnavailableException e) {
          // An interrupt that lands inside the driver (a JDBC or socket call) surfaces there as a
          // failure with the flag still set; for a waiting acquire it is the interrupt that counts.
          if (Thread.interrupted()) {
            throw new InterruptedException();
          }
          wait.failWith("the lock store failed", e);
          throw e;
        }
        if (result instanceof AcquireResult.Acquired) {
          wait.set(Attr.bool("fw.lock.acquired", true));
          return result;
        }
        long leftNanos = waitNanos - (clock.nanos() - startedAt);
        if (leftNanos <= 0) {
          wait.set(Attr.bool("fw.lock.acquired", false));
          return result;
        }
        if (wait == Span.none()) {
          wait =
              Trace.current()
                  .child(
                      Kind.INTERNAL,
                      key.scope() == LockKey.Scope.CLIENT ? "lock client" : "lock service",
                      Attr.string("fw.lock.key", key.name()));
        }
        long jittered = ThreadLocalRandom.current().nextLong(backoffMs / 2, backoffMs + 1);
        long leftMs = (leftNanos + 999_999L) / 1_000_000L;
        Thread.sleep(Math.max(1L, Math.min(jittered, leftMs)));
        backoffMs = Math.min(BACKOFF_MAX_MS, backoffMs * 2);
      }
    } finally {
      wait.end();
    }
  }

  // ---- funnel ------------------------------------------------------------------------------

  /** The fewest slots of a funnel. */
  public static final int MIN_FUNNEL_SLOTS = 1;

  /** The most slots of a funnel. */
  public static final int MAX_FUNNEL_SLOTS = 100;

  private static void checkFunnel(LockKey key, int slots) {
    if (slots < MIN_FUNNEL_SLOTS || slots > MAX_FUNNEL_SLOTS) {
      throw new IllegalArgumentException("funnel slots must be from 1 to 100: " + slots);
    }
    key.funnelSlot(slots - 1); // the longest slot name must fit
  }

  /**
   * Takes one of a funnel's slots once, without waiting: the slots of the key (see
   * {@link LockKey#funnelSlot}) are tried in turn from a random start, wrapping, and the first
   * acquired wins. The lease's key is the slot's key. A store failure ends the try.
   *
   * @param key the funnel's key
   * @param slots how many holders at most, 1 to 100; every holder must use the same number
   * @param lease how long to hold the slot, 100 ms to 24 h
   * @return {@link AcquireResult.Acquired} with the slot's lease, or {@link AcquireResult.Busy}
   *     when every slot is held
   * @throws IllegalArgumentException when the lease length or slots is out of range, or the
   *     longest slot name does not fit the 200-character limit
   * @throws LockStoreUnavailableException on infrastructure failure
   */
  @CheckReturnValue
  public AcquireResult tryAcquireFunnel(LockKey key, int slots, Duration lease) {
    leaseMillis(lease);
    checkFunnel(key, slots);
    int start = ThreadLocalRandom.current().nextInt(slots);
    for (int i = 0; i < slots; i++) {
      AcquireResult result = tryAcquire(key.funnelSlot((start + i) % slots), lease);
      if (result instanceof AcquireResult.Acquired) {
        return result;
      }
    }
    return new AcquireResult.Busy();
  }

  /**
   * Takes a funnel slot, repeating {@link #tryAcquireFunnel} with {@link #acquire}'s backoff until
   * one is acquired or the wait is used up. Waiters poll: no queue, no fairness.
   *
   * @param key the funnel's key
   * @param slots how many holders at most, 1 to 100
   * @param lease how long to hold the slot, 100 ms to 24 h
   * @param maxWait how long to keep trying, zero to 24 h
   * @return {@link AcquireResult.Acquired} or {@link AcquireResult.Busy}
   * @throws InterruptedException when the calling thread is interrupted
   * @throws IllegalArgumentException when an argument is out of range
   * @throws LockStoreUnavailableException on infrastructure failure
   */
  @CheckReturnValue
  public AcquireResult acquireFunnel(LockKey key, int slots, Duration lease, Duration maxWait)
      throws InterruptedException {
    leaseMillis(lease);
    checkMaxWait(maxWait);
    checkFunnel(key, slots);
    return retryTry(key, maxWait, () -> tryAcquireFunnel(key, slots, lease));
  }

  /**
   * Runs an action while holding one slot of the funnel, exactly as {@link #withLock} does for a
   * lock (refresh every third of the lease, loss interrupts the caller, release afterwards). The
   * lease passed to the action is the slot's.
   *
   * @param <T> the type the action returns
   * @param key the funnel's key
   * @param slots how many holders at most, 1 to 100
   * @param lease the lease length, 100 ms to 24 h
   * @param maxWait how long to wait for a slot, zero to 24 h
   * @param action the work
   * @return {@link WithLockResult.Completed}, {@link WithLockResult.NotAcquired} or
   *     {@link WithLockResult.Lost}
   * @throws InterruptedException when interrupted while waiting for a slot
   * @throws IllegalArgumentException when an argument is out of range
   * @throws LockStoreUnavailableException on infrastructure failure while acquiring
   */
  @CheckReturnValue
  public <T extends @Nullable Object> WithLockResult<T> withFunnel(
      LockKey key, int slots, Duration lease, Duration maxWait, LockedAction<T> action)
      throws InterruptedException {
    AcquireResult acquired = acquireFunnel(key, slots, lease, maxWait);
    if (!(acquired instanceof AcquireResult.Acquired a)) {
      return new WithLockResult.NotAcquired<>();
    }
    return runHeld(a.lease(), lease, action);
  }

  // ---- refresh and release -----------------------------------------------------------------

  /**
   * Extends a lease. Acts only while the lease has not expired on the store's clock.
   *
   * @param lease a lease from this store
   * @param newLease the new lease length, counted from now, 100 ms to 24 h
   * @return {@link RefreshResult.Refreshed} with a new lease value, or {@link RefreshResult.Lost}
   * @throws IllegalArgumentException when the lease is not from this store, or the length is out
   *     of range
   * @throws LockStoreUnavailableException on infrastructure failure
   */
  @CheckReturnValue
  public RefreshResult refresh(Lease lease, Duration newLease) {
    LeaseValue held = own(lease);
    long leaseMillis = leaseMillis(newLease);
    long sentAt = clock.nanos();
    boolean ok =
        driver.refresh(held.key().stored(), held.ownerToken(), held.fencingToken(), leaseMillis);
    if (!ok) {
      return new RefreshResult.Lost();
    }
    return new RefreshResult.Refreshed(
        new LeaseValue(
            held.key(),
            held.ownerToken(),
            held.fencingToken(),
            sentAt + millisToNanos(leaseMillis),
            this));
  }

  /**
   * Releases a lease so the next acquire can succeed at once. Acts only while the lease has not
   * expired on the store's clock.
   *
   * @param lease a lease from this store
   * @return {@link ReleaseResult.Released} or {@link ReleaseResult.NotHeld}
   * @throws IllegalArgumentException when the lease is not from this store
   * @throws LockStoreUnavailableException on infrastructure failure
   */
  public ReleaseResult release(Lease lease) {
    LeaseValue held = own(lease);
    boolean ok = driver.release(held.key().stored(), held.ownerToken(), held.fencingToken());
    return ok ? new ReleaseResult.Released() : new ReleaseResult.NotHeld();
  }

  // ---- withLock ----------------------------------------------------------------------------

  /**
   * Runs an action while holding the lock, refreshing the lease every third of its length on a
   * virtual thread that is always stopped before this method returns.
   *
   * <p>If a refresh finds the lease lost, or fails or does not answer until the lease's local
   * deadline has passed, the lock is lost: the calling thread is interrupted. The result is then
   * {@link WithLockResult.Lost}, and the caller must treat the work as having run without
   * exclusion. It is {@code Lost} too when the lease has expired by the time the action ends, or
   * when the release finds the lock no longer held. The release is waited for at most 5 seconds,
   * and never past the lease's deadline. An exception from the action is rethrown after cleanup: unchecked ones unchanged,
   * checked ones wrapped in {@link LockedActionException}. An {@link InterruptedException} thrown
   * by the action because of a loss is not rethrown.
   *
   * @param <T> the type the action returns
   * @param key what to lock
   * @param lease the lease length, 100 ms to 24 h
   * @param maxWait how long to wait for the lock, zero to 24 h
   * @param action the work
   * @return {@link WithLockResult.Completed}, {@link WithLockResult.NotAcquired} or
   *     {@link WithLockResult.Lost}
   * @throws InterruptedException when interrupted while waiting for the lock
   * @throws IllegalArgumentException when the lease length or the wait is out of range
   * @throws LockStoreUnavailableException on infrastructure failure while acquiring
   */
  @CheckReturnValue
  public <T extends @Nullable Object> WithLockResult<T> withLock(
      LockKey key, Duration lease, Duration maxWait, LockedAction<T> action)
      throws InterruptedException {
    AcquireResult acquired = acquire(key, lease, maxWait);
    if (!(acquired instanceof AcquireResult.Acquired a)) {
      return new WithLockResult.NotAcquired<>();
    }
    return runHeld(a.lease(), lease, action);
  }

  /** State shared between the calling thread and its refresher. */
  private static final class Held {
    private final ReentrantLock lock = new ReentrantLock();
    private final Thread worker;
    private volatile Lease current;
    private boolean actionDone;
    private boolean lost;
    private boolean interruptSent;

    Held(Thread worker, Lease current) {
      this.worker = worker;
      this.current = current;
    }

    Lease current() {
      return current;
    }

    void setCurrent(Lease lease) {
      current = lease;
    }

    /** The refresher found the lock lost: interrupt the action, unless it already ended. */
    void signalLoss() {
      lock.lock();
      try {
        if (!actionDone && !lost) {
          lost = true;
          interruptSent = true;
          worker.interrupt();
        }
      } finally {
        lock.unlock();
      }
    }

    /** The action ended. From now on no loss is signalled. Returns whether it was lost before. */
    boolean endAction() {
      lock.lock();
      try {
        actionDone = true;
        return lost;
      } finally {
        lock.unlock();
      }
    }

    boolean interruptSent() {
      lock.lock();
      try {
        return interruptSent;
      } finally {
        lock.unlock();
      }
    }
  }

  private <T extends @Nullable Object> WithLockResult<T> runHeld(
      Lease first, Duration leaseLength, LockedAction<T> action) {
    Held held = new Held(Thread.currentThread(), first);
    Thread refresher =
        Thread.ofVirtual()
            .name("fw-lock-refresher")
            .unstarted(() -> refreshLoop(held, leaseLength));
    activeRefreshers.incrementAndGet();
    refresher.start();

    Outcome<T> outcome = invoke(action, first);

    boolean lost = held.endAction() || held.current().expiredLocally();
    refresher.interrupt();
    boolean interruptedWhileJoining = false;
    while (true) {
      try {
        refresher.join();
        break;
      } catch (InterruptedException e) {
        interruptedWhileJoining = true;
      }
    }
    if (held.interruptSent()) {
      // Our own loss interrupt may still be pending if the action never blocked.
      Thread.interrupted();
    }
    if (interruptedWhileJoining) {
      Thread.currentThread().interrupt();
    }

    if (!lost) {
      lost = releaseFindsItLost(held.current());
    }

    return switch (outcome) {
      case Outcome.Threw<T> threw -> {
        Throwable thrown = threw.thrown();
        if (held.interruptSent() && thrown instanceof InterruptedException) {
          yield new WithLockResult.Lost<>(null);
        }
        if (thrown instanceof RuntimeException re) {
          throw re;
        }
        if (thrown instanceof Error err) {
          throw err;
        }
        if (thrown instanceof InterruptedException) {
          Thread.currentThread().interrupt();
        }
        throw new LockedActionException((Exception) thrown);
      }
      case Outcome.Returned<T> returned ->
          lost
              ? new WithLockResult.Lost<>(returned.value())
              : new WithLockResult.Completed<>(returned.value());
    };
  }

  /** What the action did: returned a value, or threw. */
  private sealed interface Outcome<T extends @Nullable Object> {
    record Returned<T extends @Nullable Object>(T value) implements Outcome<T> {}

    record Threw<T extends @Nullable Object>(Throwable thrown) implements Outcome<T> {}
  }

  private static <T extends @Nullable Object> Outcome<T> invoke(
      LockedAction<T> action, Lease lease) {
    try {
      return new Outcome.Returned<>(action.run(lease));
    } catch (Throwable t) {
      return new Outcome.Threw<>(t);
    }
  }

  /**
   * Releases the lease after the action and answers whether the store said it was no longer held. A
   * release that fails or does not answer says nothing about the time the action ran in.
   */
  private boolean releaseFindsItLost(Lease lease) {
    long wait = Math.min(remainingNanos(lease), RELEASE_WAIT_MAX_NANOS);
    boolean interrupted = Thread.interrupted(); // the release is sent whatever the action left set
    long deadline = clock.nanos() + wait;
    FutureTask<ReleaseResult> call = start("fw-lock-release", () -> release(lease));
    try {
      while (true) {
        try {
          return switch (call.get(Math.max(0, deadline - clock.nanos()), TimeUnit.NANOSECONDS)) {
            case ReleaseResult.Released r -> false;
            case ReleaseResult.NotHeld n -> {
              LOG.warn("lock {} lost: it was no longer held when it was released", lease.key());
              yield true;
            }
          };
        } catch (InterruptedException e) {
          interrupted = true;
        }
      }
    } catch (TimeoutException e) {
      call.cancel(true);
      LOG.warn("releasing lock {} did not answer; it is left to expire", lease.key());
    } catch (ExecutionException e) {
      LOG.warn("could not release lock {}", lease.key(), e.getCause());
    } finally {
      if (interrupted) {
        Thread.currentThread().interrupt();
      }
    }
    return false;
  }

  private long remainingNanos(Lease lease) {
    return Math.max(0, own(lease).deadlineNanos() - clock.nanos());
  }

  /**
   * Starts a driver call on a thread of its own, inside the caller's span, so that a call that
   * hangs can be given up. The caller cancels a call it gives up, but a driver may ignore that;
   * what such a call answers later is not looked at.
   */
  private static <T> FutureTask<T> start(String name, Callable<T> call) {
    Span span = Trace.current();
    FutureTask<T> task = new FutureTask<>(call);
    Thread.ofVirtual().name(name).start(() -> span.run(task::run));
    return task;
  }

  private void refreshLoop(Held held, Duration leaseLength) {
    try {
      long periodMs = Math.max(1L, leaseLength.toMillis() / 3);
      long retryMs = Math.max(10L, Math.min(periodMs, REFRESH_RETRY_MAX_MS));
      long sleepMs = periodMs;
      while (true) {
        Thread.sleep(sleepMs); // an interrupt is the request to stop
        Lease current = held.current();
        long remaining = remainingNanos(current);
        if (remaining == 0) {
          LOG.warn("lock {} lost: its lease ended before it was refreshed", current.key());
          held.signalLoss();
          return;
        }
        FutureTask<RefreshResult> call =
            start("fw-lock-refresh", () -> refresh(current, leaseLength));
        try {
          switch (call.get(remaining, TimeUnit.NANOSECONDS)) {
            case RefreshResult.Refreshed r -> {
              held.setCurrent(r.lease());
              sleepMs = periodMs;
            }
            case RefreshResult.Lost l -> {
              held.signalLoss();
              return;
            }
          }
        } catch (TimeoutException e) {
          call.cancel(true);
          LOG.warn("lock {} lost: refresh did not answer until the lease deadline", current.key());
          held.signalLoss();
          return;
        } catch (ExecutionException e) {
          remaining = remainingNanos(current);
          if (remaining == 0) {
            LOG.warn(
                "lock {} lost: refresh kept failing until the lease deadline",
                current.key(),
                e.getCause());
            held.signalLoss();
            return;
          }
          LOG.warn(
              "refreshing lock {} failed; will retry until its deadline",
              current.key(),
              e.getCause());
          // the last retry falls on the deadline, so the loss is told then and not a retry later
          sleepMs = Math.min(retryMs, TimeUnit.NANOSECONDS.toMillis(remaining) + 1);
        }
      }
    } catch (InterruptedException e) {
      // stop requested
    } finally {
      activeRefreshers.decrementAndGet();
    }
  }

  // ---- helpers -----------------------------------------------------------------------------

  private LeaseValue own(Lease lease) {
    if (lease instanceof LeaseValue v && v.store() == this) {
      return v;
    }
    throw new IllegalArgumentException("this lease was not issued by this lock store");
  }

  private static long leaseMillis(Duration lease) {
    if (lease.compareTo(MIN_LEASE) < 0 || lease.compareTo(MAX_LEASE) > 0) {
      throw new IllegalArgumentException("lease must be from 100ms to 24h: " + lease);
    }
    return lease.toMillis();
  }

  private static long millisToNanos(long millis) {
    return millis * 1_000_000L;
  }

  private String newOwnerToken() {
    byte[] bytes = new byte[16];
    random.nextBytes(bytes);
    return HexFormat.of().formatHex(bytes);
  }

  @Override
  public String toString() {
    return "LockStore[" + driver.getClass().getSimpleName() + "]";
  }
}
