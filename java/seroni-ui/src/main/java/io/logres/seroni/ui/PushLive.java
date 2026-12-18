package io.logres.seroni.ui;

import io.logres.seroni.context.Context;
import io.logres.seroni.http.DrainSignal;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.push.Pushes;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import org.jspecify.annotations.Nullable;

/**
 * The server-rendered live bridge: a Datastar SSE response ({@link Views#stream}) that renders once
 * on connect and then again on a fallback poll ({@link Options#fallbackPoll}, by default every 15
 * seconds), ending cleanly on server drain. A service does not host push streams (push contract
 * section 18): the Logres push gateway delivers pushes to browsers, so there is nothing in-process
 * to watch, and the page refreshes by polling.
 *
 * <p>The entry point keeps the {@code pushes}, {@code context} and {@code topics} parameters of
 * the version that watched in-process; they are not used.
 */
public final class PushLive {

  /** Default coalescing window for burst pushes (150ms); not used while the bridge polls. */
  public static final Duration DEFAULT_DEBOUNCE = Duration.ofMillis(150);

  /** Default fallback poll interval (15s). */
  public static final Duration DEFAULT_FALLBACK_POLL = Duration.ofSeconds(15);

  /** Default SSE heartbeat interval keeping quiet streams alive behind ALB (25s). */
  public static final Duration DEFAULT_HEARTBEAT = Duration.ofSeconds(25);

  private PushLive() {}

  /**
   * Configuration for {@link #stream}.
   *
   * @param debounce coalescing window for burst pushes; not used while the bridge polls
   * @param fallbackPoll periodic refresh interval (zero disables the refresh)
   * @param initialRender whether to render once immediately on SSE connect
   * @param heartbeat interval for SSE {@code : ping} keep-alive comments; not used while the bridge
   *     polls (zero disables heartbeats)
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

  /** {@link #stream(Request, Views, Pushes, Context, List, Views.Events, Options)} with default options. */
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
   * Streams Datastar patches: {@code render} runs on connect (when {@link Options#initialRender})
   * and then on every fallback poll, until the stream is closed or the server drains.
   *
   * @param request the Datastar HTTP request
   * @param views the view helper
   * @param pushes not used: a service does not host push streams
   * @param context not used
   * @param topics not used
   * @param render callback rendering one or more Datastar patches on connect and each poll
   * @param options fallback poll and initial render settings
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
  static Response streamUntil(Request request, Views views, Rendering render, Options options) {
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
            if (options.initialRender() && !render.render(patches)) {
              return;
            }
            runFallbackPoll(patches, render, options.fallbackPoll(), draining);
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
