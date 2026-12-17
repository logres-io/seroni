package io.logres.seroni.trace;

import io.logres.seroni.core.ErrorLog;
import io.logres.seroni.core.MonotonicClock;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Stands between the tracer and an exporter (tracing contract, section 8): {@link #keep} is the
 * tracer's sink and never blocks, {@link #start} sends batches on a thread of its own, {@link
 * #close} sends what is left at shutdown. A full queue drops spans and counts them; a batch that
 * cannot be sent is tried twice more and then dropped and counted.
 */
public final class ExportQueue {

  /** The result label of spans that were sent. */
  public static final String EXPORTED = "exported";

  /** The result label of spans dropped because the queue was full or closed. */
  public static final String DROPPED_QUEUE = "dropped_queue";

  /** The result label of spans dropped because their batch could not be sent. */
  public static final String DROPPED_SEND = "dropped_send";

  /** How many spans wait at most unless the options say otherwise. */
  public static final int DEFAULT_SIZE = 2048;

  /** The most spans one export carries unless the options say otherwise. */
  public static final int DEFAULT_BATCH_SIZE = 512;

  /** How often waiting spans are sent when no batch fills, unless the options say otherwise. */
  public static final Duration DEFAULT_INTERVAL = Duration.ofSeconds(5);

  /** What bounds one export unless the options say otherwise. */
  public static final Duration DEFAULT_EXPORT_TIMEOUT = Duration.ofSeconds(10);

  private static final Duration DEFAULT_BACKOFF = Duration.ofMillis(500);
  private static final int SEND_RETRIES = 2;
  private static final int FAILING_AFTER = 3;

  private static final Logger LOG = LoggerFactory.getLogger(ExportQueue.class);

  /** Told how many spans had a result (metrics). */
  @FunctionalInterface
  public interface Counted {

    /**
     * Counts spans.
     *
     * @param result {@link #EXPORTED}, {@link #DROPPED_QUEUE} or {@link #DROPPED_SEND}
     * @param spans how many
     */
    void count(String result, int spans);
  }

  private final Exporter exporter;
  private final MonotonicClock clock;
  private final int size;
  private final int batchSize;
  private final Duration interval;
  private final Duration exportTimeout;
  private final Duration backoff;
  private final @Nullable Counted counted;
  private final @Nullable Consumer<Duration> timed;

  private final ReentrantLock lock = new ReentrantLock();
  private final Condition wake = lock.newCondition();
  // guarded by lock
  private List<SpanData> buffer = new ArrayList<>();
  private boolean closed;
  private boolean stopping;
  private boolean woken;
  private @Nullable Thread sender;

  private final ReentrantLock sending = new ReentrantLock(); // one drain at a time
  private final AtomicInteger fails = new AtomicInteger();

  private ExportQueue(Builder b) {
    this.exporter = b.exporter;
    this.clock = b.clock;
    this.size = b.size == 0 ? DEFAULT_SIZE : b.size;
    this.batchSize = b.batchSize == 0 ? DEFAULT_BATCH_SIZE : b.batchSize;
    this.interval = b.interval.isZero() ? DEFAULT_INTERVAL : b.interval;
    this.exportTimeout = b.exportTimeout.isZero() ? DEFAULT_EXPORT_TIMEOUT : b.exportTimeout;
    this.backoff = b.backoff.isZero() ? DEFAULT_BACKOFF : b.backoff;
    this.counted = b.counted;
    this.timed = b.timed;
  }

  /**
   * Starts describing a queue.
   *
   * @param exporter what receives the batches
   * @return a builder
   */
  public static Builder builder(Exporter exporter) {
    return new Builder(exporter);
  }

  /** Describes an {@link ExportQueue}. */
  public static final class Builder {
    private final Exporter exporter;
    private MonotonicClock clock = MonotonicClock.system();
    private int size;
    private int batchSize;
    private Duration interval = Duration.ZERO;
    private Duration exportTimeout = Duration.ZERO;
    private Duration backoff = Duration.ZERO;
    private @Nullable Counted counted;
    private @Nullable Consumer<Duration> timed;

    private Builder(Exporter exporter) {
      this.exporter = exporter;
    }

    /**
     * Sets the clock that times the exports; the default is the system's.
     *
     * @param value the clock
     * @return this builder
     */
    public Builder clock(MonotonicClock value) {
      this.clock = value;
      return this;
    }

    /**
     * Sets how many spans wait at most; 0 for {@link ExportQueue#DEFAULT_SIZE}. More are dropped
     * and counted.
     *
     * @param value the size
     * @return this builder
     */
    public Builder size(int value) {
      this.size = value;
      return this;
    }

    /**
     * Sets the most spans one export carries; 0 for {@link ExportQueue#DEFAULT_BATCH_SIZE}.
     *
     * @param value the batch size
     * @return this builder
     */
    public Builder batchSize(int value) {
      this.batchSize = value;
      return this;
    }

    /**
     * Sets how often waiting spans are sent when no batch fills; zero for {@link
     * ExportQueue#DEFAULT_INTERVAL}.
     *
     * @param value the interval
     * @return this builder
     */
    public Builder interval(Duration value) {
      this.interval = value;
      return this;
    }

    /**
     * Sets what bounds one export; zero for {@link ExportQueue#DEFAULT_EXPORT_TIMEOUT}.
     *
     * @param value the time-out
     * @return this builder
     */
    public Builder exportTimeout(Duration value) {
      this.exportTimeout = value;
      return this;
    }

    /**
     * Sets the wait before the first retry, doubled for the second; zero for half a second.
     *
     * @param value the wait
     * @return this builder
     */
    public Builder backoff(Duration value) {
      this.backoff = value;
      return this;
    }

    /**
     * Sets who is told how many spans had each result (metrics).
     *
     * @param value the listener
     * @return this builder
     */
    public Builder counted(Counted value) {
      this.counted = value;
      return this;
    }

    /**
     * Sets who is told how long each export took (metrics).
     *
     * @param value the listener
     * @return this builder
     */
    public Builder timed(Consumer<Duration> value) {
      this.timed = value;
      return this;
    }

    /**
     * Builds the queue.
     *
     * @return the queue
     * @throws IllegalArgumentException when a size or a duration is negative
     */
    public ExportQueue build() {
      if (size < 0
          || batchSize < 0
          || interval.isNegative()
          || exportTimeout.isNegative()
          || backoff.isNegative()) {
        throw new IllegalArgumentException("trace: a queue's sizes and durations must not be negative");
      }
      return new ExportQueue(this);
    }
  }

  /**
   * Queues the spans of a kept part. It never blocks: what does not fit is dropped and counted, as
   * is everything after {@link #close}.
   *
   * @param spans the spans, in the order they ended
   */
  public void keep(List<SpanData> spans) {
    int fit = 0;
    lock.lock();
    try {
      if (!closed) {
        fit = Math.min(spans.size(), size - buffer.size());
        buffer.addAll(spans.subList(0, fit));
      }
      if (buffer.size() >= batchSize) {
        woken = true;
        wake.signalAll();
      }
    } finally {
      lock.unlock();
    }
    count(DROPPED_QUEUE, spans.size() - fit);
  }

  /**
   * Starts the thread that sends batches every interval, and sooner when one fills. A second call
   * does nothing.
   */
  public void start() {
    lock.lock();
    try {
      if (sender != null || closed) {
        return;
      }
      sender = Thread.ofVirtual().name("trace-export").start(this::sendLoop);
    } finally {
      lock.unlock();
    }
  }

  private void sendLoop() {
    while (true) {
      lock.lock();
      try {
        long remaining = interval.toNanos();
        while (!stopping && !woken && remaining > 0) {
          remaining = wake.awaitNanos(remaining);
        }
        if (stopping) {
          return; // what is left is sent by close
        }
        woken = false;
      } catch (InterruptedException e) {
        return;
      } finally {
        lock.unlock();
      }
      drain(Long.MAX_VALUE);
    }
  }

  /** Sends everything that waits. */
  public void flush() {
    drain(Long.MAX_VALUE);
  }

  /**
   * Stops the sending thread, sends everything that waits, refuses what comes later and shuts the
   * exporter down. What cannot be sent in time is dropped and counted.
   *
   * @param within how long the whole of it may take
   */
  public void close(Duration within) {
    long deadline = clock.nanos() + Math.max(0, within.toNanos());
    Thread running;
    lock.lock();
    try {
      closed = true;
      stopping = true;
      wake.signalAll();
      running = sender;
    } finally {
      lock.unlock();
    }
    if (running != null) {
      try {
        running.join(Duration.ofNanos(Math.max(1, deadline - clock.nanos())));
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
      }
    }
    drain(deadline);
    try {
      exporter.shutdown();
    } catch (Exception e) {
      ErrorLog.add(LOG.atWarn(), e).log("the trace exporter did not shut down cleanly");
    }
  }

  /**
   * Whether the last three batches in a row could not be sent: the tracing health check is down.
   *
   * @return true while exports fail
   */
  public boolean failing() {
    return fails.get() >= FAILING_AFTER;
  }

  private List<SpanData> take() {
    lock.lock();
    try {
      int n = Math.min(buffer.size(), batchSize);
      if (n == 0) {
        return List.of();
      }
      List<SpanData> batch = List.copyOf(buffer.subList(0, n));
      buffer = new ArrayList<>(buffer.subList(n, buffer.size()));
      return batch;
    } finally {
      lock.unlock();
    }
  }

  /** Sends batch after batch until none is left; batches that cannot start before the deadline are dropped. */
  private void drain(long deadline) {
    boolean bounded = deadline != Long.MAX_VALUE;
    try {
      if (bounded) {
        if (!sending.tryLock(Math.max(0, deadline - clock.nanos()), TimeUnit.NANOSECONDS)) {
          dropRest();
          return;
        }
      } else {
        sending.lockInterruptibly();
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      if (bounded) {
        dropRest();
      }
      return;
    }
    try {
      for (List<SpanData> batch = take(); !batch.isEmpty(); batch = take()) {
        send(batch, deadline);
      }
    } finally {
      sending.unlock();
    }
  }

  private void dropRest() {
    for (List<SpanData> batch = take(); !batch.isEmpty(); batch = take()) {
      dropped(batch, null);
    }
  }

  /** Exports one batch, trying again twice with a doubling wait, and then drops it. */
  private void send(List<SpanData> batch, long deadline) {
    @Nullable Exception last = null;
    for (int attempt = 0; ; attempt++) {
      long left = deadline == Long.MAX_VALUE ? Long.MAX_VALUE : deadline - clock.nanos();
      if (left <= 0 || Thread.currentThread().isInterrupted()) {
        break; // no time is left: the batch is dropped without another try
      }
      Duration within = left < exportTimeout.toNanos() ? Duration.ofNanos(left) : exportTimeout;
      long start = clock.nanos();
      try {
        exporter.export(batch, within);
        last = null;
      } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        last = e;
      } catch (Exception e) {
        last = e;
      }
      Consumer<Duration> timer = timed;
      if (timer != null) {
        timer.accept(Duration.ofNanos(clock.nanos() - start));
      }
      if (last == null) {
        fails.set(0);
        count(EXPORTED, batch.size());
        return;
      }
      if (attempt == SEND_RETRIES || !pause(backoff.toNanos() << attempt, deadline)) {
        break;
      }
    }
    dropped(batch, last);
  }

  private void dropped(List<SpanData> batch, @Nullable Exception cause) {
    fails.incrementAndGet();
    count(DROPPED_SEND, batch.size());
    // the exporter's message is its own to keep free of addresses and credentials
    LOG.atWarn()
        .addKeyValue("spans", batch.size())
        .addKeyValue("error", cause == null ? "no time was left" : String.valueOf(cause.getMessage()))
        .log("spans could not be exported and were dropped");
  }

  /** Waits; false when the deadline would pass first or the thread is interrupted. */
  private boolean pause(long nanos, long deadline) {
    if (deadline != Long.MAX_VALUE && deadline - clock.nanos() <= nanos) {
      return false;
    }
    try {
      TimeUnit.NANOSECONDS.sleep(nanos);
      return true;
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return false;
    }
  }

  private void count(String result, int n) {
    Counted to = counted;
    if (n > 0 && to != null) {
      to.count(result, n);
    }
  }
}
