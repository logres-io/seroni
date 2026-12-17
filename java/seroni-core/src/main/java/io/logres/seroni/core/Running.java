package io.logres.seroni.core;

import io.logres.seroni.config.Config;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.trace.Tracer;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.locks.ReentrantLock;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * A running application created by {@link App#start}. Holds the typed services value returned by
 * the application's build function and coordinates graceful shutdown in reverse order on {@link
 * #close()}.
 *
 * @param <T> the typed services record/handle returned by the build function (or {@link Void})
 */
public final class Running<T extends @Nullable Object> implements AutoCloseable {

  private static final Logger LOG = LoggerFactory.getLogger(Running.class);

  private final String name;
  private final T services;
  private final Config config;
  private final Health health;
  private final Metrics metrics;
  private final Tracer tracer;
  private final Ids ids;
  private final Background background;
  private final Duration drain;
  private final List<String> moduleIds;
  private final List<Boot.NamedAction> stopServingActions;
  private final List<Boot.NamedAction> shutdownActions;
  private final ReentrantLock closeLock = new ReentrantLock();
  private boolean closed;
  private @Nullable Thread shutdownHook;

  Running(String name, T services, Boot boot) {
    this.name = name;
    this.services = services;
    this.config = boot.config();
    this.health = boot.health();
    this.metrics = boot.metrics();
    this.tracer = boot.tracer();
    this.ids = boot.ids();
    this.background = boot.background();
    this.drain = boot.shutdownDrain();
    this.moduleIds = boot.declarations().moduleIds();
    this.stopServingActions = boot.stopServingActions();
    this.shutdownActions = boot.shutdownActions();
  }

  /** The typed services handle returned by the build function. */
  public T services() {
    return services;
  }

  /** The application name. */
  public String name() {
    return name;
  }

  /** The declared module ids, in declaration order. */
  public List<String> moduleIds() {
    return moduleIds;
  }

  /** The resolved configuration. */
  public Config config() {
    return config;
  }

  /** The health check registry. */
  public Health health() {
    return health;
  }

  /** The metrics registry. */
  public Metrics metrics() {
    return metrics;
  }

  /** The application tracer. */
  public Tracer tracer() {
    return tracer;
  }

  /** The TSID generator. */
  public Ids ids() {
    return ids;
  }

  /** The per-step shutdown drain period ({@code app.shutdown.drain}). */
  public Duration shutdownDrain() {
    return drain;
  }

  void installShutdownHook() {
    Thread hook = new Thread(this::close, "app-shutdown-hook");
    shutdownHook = hook;
    Runtime.getRuntime().addShutdownHook(hook);
  }

  /**
   * Shuts down gracefully: stops background loops first, then runs {@code onStopServing} actions in
   * reverse order, then runs {@code onShutdown}/{@code onClose} actions in reverse order. Each step
   * is bounded by {@code app.shutdown.drain}. Safe to call more than once.
   */
  @Override
  public void close() {
    closeLock.lock();
    try {
      if (closed) {
        return;
      }
      closed = true;
      Thread hook = shutdownHook;
      if (hook != null && hook != Thread.currentThread()) {
        try {
          Runtime.getRuntime().removeShutdownHook(hook);
        } catch (IllegalStateException e) {
          LOG.debug("shutdown already in progress");
        }
      }
      background.stop(drain);
      List<Boot.NamedAction> stopServing = new ArrayList<>(stopServingActions);
      Collections.reverse(stopServing);
      for (Boot.NamedAction step : stopServing) {
        Shutdown.runBounded("stopServing '" + step.name() + "'", drain, () -> step.action().run());
      }
      List<Boot.NamedAction> shutdown = new ArrayList<>(shutdownActions);
      Collections.reverse(shutdown);
      for (Boot.NamedAction step : shutdown) {
        Shutdown.runBounded("shutdown '" + step.name() + "'", drain, () -> step.action().run());
      }
    } finally {
      closeLock.unlock();
    }
  }
}
