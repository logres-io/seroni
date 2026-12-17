package io.logres.seroni.ui;

import io.logres.seroni.context.Context;
import io.logres.seroni.http.DrainSignal;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.push.Pushes;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.jspecify.annotations.Nullable;

/**
 * Bridges {@link Pushes} to a Datastar SSE response ({@link Views#stream}): watches topics
 * in-process for {@code context}'s client, waits until the watch is open before the first render (a
 * change made after that render's read is always rendered again), coalesces burst pushes over a
 * short debounce window, emits periodic {@code : ping} heartbeats to keep ALB/proxy streams open,
 * ends cleanly on server drain, and emits Datastar HTML morph patches without browser polling.
 * Falls back transparently to periodic polling when {@code pushes} is {@code null}.
 */
public final class PushLive {

  /** Default coalescing window for burst pushes (150ms). */
  public static final Duration DEFAULT_DEBOUNCE = Duration.ofMillis(150);

  /** Default fallback poll interval when no local push hub is present (15s). */
  public static final Duration DEFAULT_FALLBACK_POLL = Duration.ofSeconds(15);

  /** Default SSE heartbeat interval keeping quiet streams alive behind ALB (25s). */
  public static final Duration DEFAULT_HEARTBEAT = Duration.ofSeconds(25);

  /**
   * How long the bridge waits for its watch to say it is open before the first render. Opening is
   * an in-memory subscription, so the wait is short; past it the render goes ahead, and a change
   * made before the watch opens shows with the next push.
   */
  static final Duration OPEN_WAIT = Duration.ofSeconds(2);

  private PushLive() {}

  /**
   * Configuration for {@link #stream}.
   *
   * @param debounce coalescing window for burst pushes (zero disables debouncing)
   * @param fallbackPoll periodic refresh interval used when {@code pushes} is null (zero disables)
   * @param initialRender whether to render once immediately on SSE connect
   * @param heartbeat interval for SSE {@code : ping} keep-alive comments (zero disables heartbeats)
   */
  public record Options(
      Duration debounce, Duration fallbackPoll, boolean initialRender, Duration heartbeat) {

    /** Backwards-compatible constructor using {@link #DEFAULT_HEARTBEAT}. */
    public Options(Duration debounce, Duration fallbackPoll, boolean initialRender) {
      this(debounce, fallbackPoll, initialRender, DEFAULT_HEARTBEAT);
    }

    /** Default options: 150ms debounce, 15s fallback poll, initial render enabled, 25s heartbeat. */
    public static Options defaults() {
      return new Options(DEFAULT_DEBOUNCE, DEFAULT_FALLBACK_POLL, true, DEFAULT_HEARTBEAT);
    }

    public Options withDebounce(Duration value) {
      return new Options(value, fallbackPoll, initialRender, heartbeat);
    }

    public Options withFallbackPoll(Duration value) {
      return new Options(debounce, value, initialRender, heartbeat);
    }

    public Options withoutInitialRender() {
      return new Options(debounce, fallbackPoll, false, heartbeat);
    }

    public Options withHeartbeat(Duration value) {
      return new Options(debounce, fallbackPoll, initialRender, value);
    }
  }

  /**
   * Streams Datastar patches driven by live push notifications on {@code topics} using default
   * options.
   */
  public static Response stream(
      Request request,
      Views views,
      @Nullable Pushes pushes,
      Context context,
      List<String> topics,
      Views.Events render) {
    return stream(request, views, pushes, context, topics, render, Options.defaults());
  }

  /**
   * Streams Datastar patches driven by live push notifications on {@code topics}.
   *
   * @param request the Datastar HTTP request
   * @param views the view helper
   * @param pushes the push module, or {@code null} to fall back to periodic polling
   * @param context caller context (client and optional principal)
   * @param topics concrete push topics to watch
   * @param render callback rendering one or more Datastar patches on initial connect and each burst
   * @param options debounce, fallback poll, initial render, and heartbeat settings
   * @return the SSE response
   */
  public static Response stream(
      Request request,
      Views views,
      @Nullable Pushes pushes,
      Context context,
      List<String> topics,
      Views.Events render,
      Options options) {
    return streamUntil(
        request,
        views,
        pushes,
        context,
        topics,
        patches -> {
          render.run(patches);
          return true;
        },
        options);
  }

  /**
   * Renders one burst and says whether the stream goes on: false ends it cleanly after this render
   * (a long run that reached a final state, {@link LongRunViews}).
   */
  @FunctionalInterface
  interface Rendering {
    boolean render(Patches patches) throws Exception;
  }

  /** {@link #stream} whose render may end the stream by answering false. */
  static Response streamUntil(
      Request request,
      Views views,
      @Nullable Pushes pushes,
      Context context,
      List<String> topics,
      Rendering render,
      Options options) {
    return views.stream(
        request,
        patches -> {
          Thread streamThread = Thread.currentThread();
          AtomicBoolean draining = new AtomicBoolean(false);
          DrainSignal.Subscription drainSub =
              request
                  .drain()
                  .onBegin(
                      () -> {
                        draining.set(true);
                        streamThread.interrupt();
                      });
          try {
            if (draining.get()) {
              return;
            }
            if (pushes == null) {
              if (options.initialRender() && !render.render(patches)) {
                return;
              }
              runFallbackPoll(patches, render, options.fallbackPoll(), draining);
              return;
            }
            ArrayBlockingQueue<Boolean> dirty = new ArrayBlockingQueue<>(1);
            AtomicBoolean watchDone = new AtomicBoolean(false);
            AtomicReference<@Nullable Exception> watchError = new AtomicReference<>();
            CountDownLatch opened = new CountDownLatch(1);
            Thread watcher =
                Thread.ofVirtual()
                    .name("fwui-push-live")
                    .start(
                        () -> {
                          try {
                            pushes.watch(
                                context, topics, entry -> dirty.offer(true), opened::countDown);
                          } catch (Exception e) {
                            watchError.set(e);
                          } finally {
                            watchDone.set(true);
                            opened.countDown();
                            dirty.offer(true);
                          }
                        });
            try {
              // the first render waits until the watch is open (or has ended, or OPEN_WAIT passed):
              // a change between that render's read and the watch would otherwise not be shown
              // until the next push
              opened.await(OPEN_WAIT.toNanos(), TimeUnit.NANOSECONDS);
              if (draining.get()) {
                return;
              }
              if (options.initialRender() && !render.render(patches)) {
                return;
              }
              long debounceNanos = Math.max(0L, options.debounce().toNanos());
              long heartbeatNanos =
                  options.heartbeat() == null ? 0L : Math.max(0L, options.heartbeat().toNanos());
              while (!Thread.currentThread().isInterrupted() && !draining.get()) {
                Boolean signal =
                    heartbeatNanos > 0
                        ? dirty.poll(heartbeatNanos, TimeUnit.NANOSECONDS)
                        : dirty.take();
                if (signal == null) {
                  if (watchDone.get() || draining.get()) {
                    break;
                  }
                  patches.ping();
                  continue;
                }
                if (watchDone.get()) {
                  Exception err = watchError.get();
                  if (err != null) {
                    throw err;
                  }
                  break;
                }
                if (debounceNanos > 0) {
                  long deadline = System.nanoTime() + debounceNanos;
                  while (!watchDone.get() && !draining.get()) {
                    long rem = deadline - System.nanoTime();
                    if (rem <= 0) {
                      break;
                    }
                    dirty.poll(rem, TimeUnit.NANOSECONDS);
                  }
                  dirty.clear();
                }
                if (draining.get() || !render.render(patches)) {
                  break;
                }
              }
            } catch (InterruptedException e) {
              if (!draining.get()) {
                Thread.currentThread().interrupt();
              }
            } finally {
              watcher.interrupt();
            }
          } finally {
            drainSub.cancel();
          }
        });
  }

  private static void runFallbackPoll(
      Patches patches, Rendering render, Duration interval, AtomicBoolean draining)
      throws Exception {
    if (interval.isZero() || interval.isNegative()) {
      return;
    }
    while (!Thread.currentThread().isInterrupted() && !draining.get()) {
      try {
        Thread.sleep(interval);
      } catch (InterruptedException e) {
        if (!draining.get()) {
          Thread.currentThread().interrupt();
        }
        return;
      }
      if (draining.get() || !render.render(patches)) {
        return;
      }
    }
  }
}
