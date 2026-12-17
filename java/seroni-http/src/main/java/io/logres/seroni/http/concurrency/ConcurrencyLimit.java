package io.logres.seroni.http.concurrency;

import io.logres.seroni.http.ClientDisconnectedException;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.logres.seroni.http.ratelimit.KeyResolver;
import io.logres.seroni.metrics.Counter;
import io.logres.seroni.metrics.Gauge;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.metrics.Timer;
import io.logres.seroni.pipeline.Middleware;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Map;
import java.util.concurrent.locks.ReentrantLock;
import org.jspecify.annotations.Nullable;

/**
 * The concurrency-limiting middleware (resilience contract, section 2).
 *
 * <pre>{@code
 * ConcurrencyLimiter api = ConcurrencyLimiter.create("api", new ConcurrencyPolicy(200, 200, Duration.ofSeconds(1)));
 * routes.use(ConcurrencyLimit.by(api).metrics(metrics).build());
 * }</pre>
 *
 * <p>A request waits for a permit when none is free and the queue has room, first in first out. It
 * is answered {@code 503 OVERLOADED} ({@code Retry-After: 1}) when the queue is full or the wait
 * ends, and {@code 429 CONCURRENCY_LIMITED} when {@link Builder#perKey} is set and its key already
 * holds the most it may. The permit is held until the handler has produced its {@link Response}
 * and released on every path, exceptions included. When the server begins to drain, queued
 * requests are answered the drain's own {@code 503 UNAVAILABLE}. A queued request whose thread is
 * interrupted leaves the queue and gets no answer (counted as {@code canceled}); the server does
 * not report a closed connection to a waiting request, so a wait the server cannot interrupt ends
 * at {@code maxWait}.
 *
 * <p>The framework's health and metrics endpoints are never limited, wherever this is placed. As
 * global middleware it runs before context resolution, so {@code perKey} with {@code
 * KeyResolvers.client()} or {@code principal()} needs it as route middleware.
 */
public final class ConcurrencyLimit {

  static final String SHARED_KEY = "-";
  static final int KEY_MAX = 200;

  private ConcurrencyLimit() {}

  /**
   * Starts a middleware.
   *
   * @param limiter the limiter whose permits it takes
   * @return a builder
   */
  public static Builder by(ConcurrencyLimiter limiter) {
    return new Builder(limiter);
  }

  /** Builds the middleware. */
  public static final class Builder {
    private final ConcurrencyLimiter limiter;
    private @Nullable KeyResolver keys;
    private int perKey;
    private Metrics metrics = Metrics.noop();

    private Builder(ConcurrencyLimiter limiter) {
      this.limiter = limiter;
    }

    /**
     * Caps what one key may hold, running and queued together, so one tenant cannot fill the
     * permits or the queue. Key resolvers are the rate-limiting ones: a null key shares one bucket
     * {@code -}, a key longer than 200 characters is replaced by its SHA-256.
     *
     * @param resolver whose cap a request counts against
     * @param max 1 to {@code maxConcurrent + maxQueued}
     * @return this builder
     * @throws IllegalArgumentException when {@code max} is out of range
     */
    public Builder perKey(KeyResolver resolver, int max) {
      int top = limiter.policy().maxConcurrent() + limiter.policy().maxQueued();
      if (max < 1 || max > top) {
        throw new IllegalArgumentException("the per-key cap must be 1 to maxConcurrent + maxQueued (" + top + "), was " + max);
      }
      this.keys = resolver;
      this.perKey = max;
      return this;
    }

    /**
     * Records {@code fw_http_concurrency_in_flight}, {@code fw_http_concurrency_queued}, {@code
     * fw_http_concurrency_rejected_total} and {@code fw_http_concurrency_wait_seconds}. Without it
     * nothing is recorded.
     *
     * @param value the registry, normally {@code app.get(Metrics.class)}
     * @return this builder
     */
    public Builder metrics(Metrics value) {
      this.metrics = value;
      return this;
    }

    /**
     * Builds the middleware.
     *
     * @return it
     */
    public Middleware<Request, Response> build() {
      return new Limit(limiter, keys, perKey, metrics).middleware();
    }
  }

  /** One built middleware: its own per-key counts, the limiter's permits. */
  private static final class Limit {
    private final ConcurrencyLimiter limiter;
    private final @Nullable KeyResolver keys;
    private final int perKey;
    private final Counter.Series[] rejected = new Counter.Series[ConcurrencyLimiter.Reason.values().length];
    private final Timer.Series waits;

    private final ReentrantLock lock = new ReentrantLock();
    /** Running plus queued per key; an entry exists only while it holds something. */
    private final Map<String, Integer> held = new HashMap<>();

    Limit(ConcurrencyLimiter limiter, @Nullable KeyResolver keys, int perKey, Metrics metrics) {
      this.limiter = limiter;
      this.keys = keys;
      this.perKey = perKey;
      String name = limiter.name();
      Gauge inFlight = metrics.gauge("fw_http_concurrency_in_flight", "Requests running under a concurrency limiter.", "limiter");
      Gauge queued = metrics.gauge("fw_http_concurrency_queued", "Requests waiting for a permit of a concurrency limiter.", "limiter");
      Counter counter =
          metrics.counter(
              "fw_http_concurrency_rejected_total",
              "Requests a concurrency limiter did not run, by reason (queue_full, wait_timeout, per_key, canceled).",
              "limiter",
              "reason");
      for (ConcurrencyLimiter.Reason reason : ConcurrencyLimiter.Reason.values()) {
        rejected[reason.ordinal()] = counter.labels(name, reason.label);
      }
      this.waits =
          metrics
              .timer("fw_http_concurrency_wait_seconds", "How long queued requests that then ran waited for a permit.", "limiter")
              .labels(name);
      limiter.attach(inFlight.labels(name), queued.labels(name));
    }

    Middleware<Request, Response> middleware() {
      return (request, next) -> {
        KeyResolver resolver = keys;
        String key = null;
        if (resolver != null) {
          key = key(resolver, request);
          if (!take(key)) {
            return refuse(ConcurrencyLimiter.Reason.PER_KEY, 429, "CONCURRENCY_LIMITED", "too many concurrent requests");
          }
        }
        try {
          ConcurrencyLimiter.Acquisition got = limiter.acquire(request.drain());
          switch (got.outcome()) {
            case RAN -> {
              try {
                if (got.queued()) {
                  waits.recordNanos(got.waitedNanos());
                }
                return next.handle(request);
              } finally {
                limiter.release();
              }
            }
            case QUEUE_FULL, WAIT_TIMEOUT -> {
              return refuse(
                  got.outcome() == ConcurrencyLimiter.Outcome.QUEUE_FULL
                      ? ConcurrencyLimiter.Reason.QUEUE_FULL
                      : ConcurrencyLimiter.Reason.WAIT_TIMEOUT,
                  503,
                  "OVERLOADED",
                  "the service is busy, try again shortly");
            }
            case CANCELED -> {
              rejected[ConcurrencyLimiter.Reason.CANCELED.ordinal()].inc();
              throw new ClientDisconnectedException(new InterruptedException("interrupted while queued"));
            }
            case DRAINED -> {
              // the drain's own answer, as for a request that arrives while draining; not counted
              return HttpErrors.error(503, "UNAVAILABLE", "the server is shutting down").header("Connection", "close");
            }
          }
          throw new IllegalStateException("unknown outcome " + got.outcome());
        } finally {
          if (key != null) {
            drop(key);
          }
        }
      };
    }

    private Response refuse(ConcurrencyLimiter.Reason reason, int status, String code, String message) {
      rejected[reason.ordinal()].inc();
      limiter.refused(reason);
      return HttpErrors.error(status, code, message).header("Retry-After", "1");
    }

    /** Counts one more request for the key; false when it already holds the cap. */
    private boolean take(String key) {
      lock.lock();
      try {
        int n = held.getOrDefault(key, 0);
        if (n >= perKey) {
          return false;
        }
        held.put(key, n + 1);
        return true;
      } finally {
        lock.unlock();
      }
    }

    private void drop(String key) {
      lock.lock();
      try {
        int n = held.getOrDefault(key, 0);
        if (n <= 1) {
          held.remove(key);
        } else {
          held.put(key, n - 1);
        }
      } finally {
        lock.unlock();
      }
    }
  }

  /** As rate limiting resolves it: no key is the shared bucket, a long key is replaced by its SHA-256. */
  static String key(KeyResolver resolver, Request request) {
    String key = resolver.key(request);
    if (key == null || key.isEmpty()) {
      return SHARED_KEY;
    }
    return key.length() > KEY_MAX ? "sha256:" + sha256(key) : key;
  }

  private static String sha256(String text) {
    try {
      return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is not available", e);
    }
  }
}
