package io.logres.seroni.http;

import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Tells requests that the server has begun to drain (http contract section 8): every request
 * running now should finish, and one that is only <em>waiting</em> (for a concurrency permit, for
 * example) should stop waiting. Reachable from a request as {@link Request#drain()}; the HTTP
 * server begins it when shutdown starts.
 */
public final class DrainSignal {

  private static final Logger LOG = LoggerFactory.getLogger(DrainSignal.class);

  /** A listener that can be taken back. */
  public interface Subscription {
    /** Stops listening; harmless when the drain already began or after a second call. */
    void cancel();
  }

  private static final DrainSignal NEVER = new DrainSignal();

  private final Set<Runnable> listeners = ConcurrentHashMap.newKeySet();
  private volatile boolean begun;

  /** A signal that has not begun. */
  public DrainSignal() {}

  /**
   * A signal that never begins, for a request that no server is draining.
   *
   * @return a shared signal; do not call {@link #begin()} on it
   */
  static DrainSignal never() {
    return NEVER;
  }

  /**
   * Whether the drain has begun.
   *
   * @return true once {@link #begin()} was called
   */
  public boolean begun() {
    return begun;
  }

  /**
   * Begins the drain: every listener runs once (on this thread), and later listeners run at once.
   * Calling it again does nothing. A listener that throws is logged and the rest still run.
   */
  public void begin() {
    if (this == NEVER) {
      throw new IllegalStateException("this signal never begins");
    }
    if (begun) {
      return;
    }
    begun = true;
    for (Runnable l : listeners) {
      if (listeners.remove(l)) {
        run(l);
      }
    }
  }

  /**
   * Runs {@code listener} when the drain begins, or at once when it already has.
   *
   * @param listener what to run; short and non-blocking, it runs on the thread that begins the drain
   * @return the subscription, to take the listener back when it is no longer waiting
   */
  public Subscription onBegin(Runnable listener) {
    listeners.add(listener);
    if (begun && listeners.remove(listener)) {
      run(listener);
    }
    return () -> listeners.remove(listener);
  }

  private static void run(Runnable listener) {
    try {
      listener.run();
    } catch (RuntimeException e) {
      LOG.warn("a drain listener failed; the drain goes on", e);
    }
  }
}
