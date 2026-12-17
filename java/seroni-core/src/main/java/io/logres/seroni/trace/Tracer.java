package io.logres.seroni.trace;

import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Consumer;
import java.util.function.Predicate;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Starts the roots of an application's local parts (tracing contract, sections 1 and 7). Safe for
 * concurrent use. An application has one, built by the core module from the {@code tracing.*}
 * settings and provided as a service; there is no global tracer.
 *
 * <pre>{@code
 * Span root = tracer.root(Kind.SERVER, "GET <unmatched>", Origin.none());
 * try {
 *   return root.call(() -> handle(request));
 * } finally {
 *   root.end();
 * }
 * }</pre>
 */
public final class Tracer {

  /** The most spans one part holds unless the options say otherwise. */
  public static final int DEFAULT_MAX_SPANS = 512;

  /** How long a part is held before it is decided on what it holds, unless the options say otherwise. */
  public static final Duration DEFAULT_MAX_PART_AGE = Duration.ofMinutes(10);

  private static final Logger LOG = LoggerFactory.getLogger(Tracer.class);

  private static final Tracer NONE = new Tracer();

  private final boolean off;
  private final InstantSource clock;
  private final TraceIds ids;
  private final @Nullable Consumer<List<SpanData>> sink;
  private final @Nullable Consumer<Decision> decided;
  private final long share; // a trace is in the share when the low 63 bits of its id are below this
  private final boolean all;
  private final Duration slow;
  private final int maxSpans;
  private final Duration maxPartAge;
  private final Set<String> warned = ConcurrentHashMap.newKeySet(); // span names left open, logged
  private volatile @Nullable Predicate<String> capture;

  private Tracer() {
    this.off = true;
    this.clock = InstantSource.system();
    this.ids = TraceIds.seeded(0);
    this.sink = null;
    this.decided = null;
    this.share = 0;
    this.all = false;
    this.slow = Duration.ZERO;
    this.maxSpans = DEFAULT_MAX_SPANS;
    this.maxPartAge = DEFAULT_MAX_PART_AGE;
  }

  private Tracer(Builder b) {
    this.off = false;
    this.clock = b.clock;
    TraceIds given = b.ids;
    this.ids = given == null ? TraceIds.random() : given;
    this.sink = b.sink;
    this.decided = b.decided;
    this.all = b.ratio >= 1;
    this.share = (long) (b.ratio * 0x1p63);
    this.slow = b.slowThreshold;
    this.maxSpans = b.maxSpans == 0 ? DEFAULT_MAX_SPANS : b.maxSpans;
    this.maxPartAge = b.maxPartAge.isZero() ? DEFAULT_MAX_PART_AGE : b.maxPartAge;
  }

  /**
   * Starts describing a tracer.
   *
   * @param clock the application's injected clock; every span's instants come from it
   * @return a builder
   */
  public static Builder builder(InstantSource clock) {
    return new Builder(clock);
  }

  /**
   * A tracer whose roots do nothing: for code that takes a tracer and is used without one.
   *
   * @return the tracer
   */
  public static Tracer none() {
    return NONE;
  }

  /** Describes a {@link Tracer}. */
  public static final class Builder {
    private final InstantSource clock;
    private @Nullable TraceIds ids;
    private @Nullable Consumer<List<SpanData>> sink;
    private @Nullable Consumer<Decision> decided;
    private double ratio;
    private Duration slowThreshold = Duration.ZERO;
    private int maxSpans;
    private Duration maxPartAge = Duration.ZERO;

    private Builder(InstantSource clock) {
      this.clock = clock;
    }

    /**
     * Sets what makes the ids; the default is seeded from the system's random source.
     *
     * @param value the generator
     * @return this builder
     */
    public Builder ids(TraceIds value) {
      this.ids = value;
      return this;
    }

    /**
     * Sets what receives the spans of each kept part, in the order they ended. It must not block.
     * Without a sink nothing is recorded; ids are still made and propagated.
     *
     * @param value the sink, usually {@link ExportQueue#keep}
     * @return this builder
     */
    public Builder sink(Consumer<List<SpanData>> value) {
      this.sink = value;
      return this;
    }

    /**
     * Sets who is told of every decision (metrics). It must not block.
     *
     * @param value the listener
     * @return this builder
     */
    public Builder decided(Consumer<Decision> value) {
      this.decided = value;
      return this;
    }

    /**
     * Sets the share of traces kept whatever happens in them; the default is 0.
     *
     * @param value 0 to 1
     * @return this builder
     */
    public Builder ratio(double value) {
      this.ratio = value;
      return this;
    }

    /**
     * Keeps a part whose root lasted at least this long; zero, the default, turns the rule off.
     *
     * @param value the threshold
     * @return this builder
     */
    public Builder slowThreshold(Duration value) {
      this.slowThreshold = value;
      return this;
    }

    /**
     * Sets the most spans one part holds; 0 for {@link Tracer#DEFAULT_MAX_SPANS}.
     *
     * @param value the limit
     * @return this builder
     */
    public Builder maxSpans(int value) {
      this.maxSpans = value;
      return this;
    }

    /**
     * Sets how long a part is held before it is decided on what it holds; zero for {@link
     * Tracer#DEFAULT_MAX_PART_AGE}.
     *
     * @param value the age
     * @return this builder
     */
    public Builder maxPartAge(Duration value) {
      this.maxPartAge = value;
      return this;
    }

    /**
     * Builds the tracer.
     *
     * @return the tracer
     * @throws IllegalArgumentException naming the option that is wrong
     */
    public Tracer build() {
      if (!(ratio >= 0 && ratio <= 1)) {
        throw new IllegalArgumentException("trace: the ratio must be between 0 and 1");
      }
      if (slowThreshold.isNegative()) {
        throw new IllegalArgumentException("trace: the slow threshold must not be negative");
      }
      if (maxSpans < 0) {
        throw new IllegalArgumentException("trace: the most spans must not be negative");
      }
      if (maxPartAge.isNegative()) {
        throw new IllegalArgumentException("trace: the part's age must not be negative");
      }
      return new Tracer(this);
    }
  }

  /**
   * Whether a trace is kept by the share alone. It is a function of the trace id and the ratio, so
   * every process with the same ratio answers the same for one trace.
   *
   * @param id the trace
   * @return true when the trace is in the share
   */
  public boolean inShare(TraceId id) {
    return all || (id.low() >>> 1) < share;
  }

  /**
   * Sets the switch that keeps every trace of a client an operator is looking at (contract section
   * 7, rule 4). It is asked, with the client's id, where the framework places a {@code Context}
   * beside a span and for each turn of {@code PerClient}; it must answer from memory, without
   * blocking. The flags module sets it; an application without one has no such switch.
   *
   * @param on whether capturing is on for that client
   */
  public void captureWhen(Predicate<String> on) {
    this.capture = on;
  }

  /**
   * Starts a local part: a request, a delivery, a firing, a loop run. The root is not yet the
   * active span: bind it with {@link Span#call} or {@link Span#run}, and end it with {@link
   * Span#end}. Whatever span is active is not its parent: use {@link Trace#call} for a span inside
   * a part.
   *
   * @param kind which side of a hop the root is
   * @param name its name
   * @param origin where it comes from
   * @param attrs attributes set when it starts
   * @return the root
   */
  public Span root(Kind kind, String name, Origin origin, Attr... attrs) {
    if (off) {
      return Span.NOOP;
    }
    @Nullable SpanContext parent = null;
    @Nullable SpanContext link = null;
    boolean verified = false;
    switch (origin) {
      case Origin.None n -> {}
      case Origin.ChildOf c -> {
        parent = c.caller();
        verified = c.verified();
      }
      case Origin.LinkedTo l -> {
        link = l.producer();
        verified = l.verified();
      }
    }
    TraceId traceId = parent != null ? parent.traceId() : ids.traceId();
    String state = parent != null ? parent.state() : "";
    Part part = new Part(this, sink != null, traceId, state);
    boolean from = (parent != null && parent.sampled()) || (link != null && link.sampled());
    if (from && verified) {
      part.raise(KeepReason.CALLER);
    } else if (inShare(traceId)) {
      part.raise(KeepReason.SHARE);
    }
    Span span = new Span(part, null, true, ids.spanId(), Map.of());
    if (!part.recording) {
      return span;
    }
    Instant now = clock.instant();
    part.lock.lock();
    try {
      part.groupStart = now;
      span.begin(kind, name, parent == null ? null : parent.spanId(), now, List.of(attrs));
      if (link != null) {
        span.link(new Link(link.traceId(), link.spanId()));
      }
      part.open.add(span);
    } finally {
      part.lock.unlock();
    }
    return span;
  }

  Instant now() {
    return clock.instant();
  }

  SpanId newSpanId() {
    return ids.spanId();
  }

  @Nullable Predicate<String> capture() {
    return capture;
  }

  /** Hands a decision to the tracer's listeners, outside the part's lock. */
  void deliver(@Nullable Decision decision, List<SpanData> spans, List<String> left) {
    for (String name : left) {
      if (warned.add(name)) {
        LOG.atWarn()
            .addKeyValue("span", name)
            .log("a span was still open when its parent ended; it was ended with it");
      }
    }
    if (decision == null || (decision.spans() == 0 && decision.dropped() == 0)) {
      return;
    }
    try {
      Consumer<Decision> listener = decided;
      if (listener != null) {
        listener.accept(decision);
      }
      Consumer<List<SpanData>> to = sink;
      if (to != null && decision.reason() != KeepReason.NO && !spans.isEmpty()) {
        to.accept(spans);
      }
    } catch (RuntimeException e) {
      // ending a span never fails the work it measured
      LOG.atWarn().addKeyValue("error_type", e.getClass().getName()).log("a tracing listener failed");
    }
  }

  /** The spans one process makes for one trace under one root. */
  static final class Part {
    final Tracer tracer;
    final boolean recording;
    final TraceId traceId;
    final String state;
    private final AtomicInteger mark = new AtomicInteger(); // the strongest reason known while it runs
    volatile boolean stream; // the part is a stream: its length is not slowness

    final ReentrantLock lock = new ReentrantLock();
    // guarded by lock
    final Set<Span> open = Collections.newSetFromMap(new IdentityHashMap<>());
    private List<SpanData> spans = new ArrayList<>(); // ended, not yet decided
    private int dropped;
    boolean failed;
    boolean closed; // the root ended
    Instant groupStart = Instant.EPOCH;

    Part(Tracer tracer, boolean recording, TraceId traceId, String state) {
      this.tracer = tracer;
      this.recording = recording;
      this.traceId = traceId;
      this.state = state;
    }

    /** Sets the part's mark to the reason when it is stronger. */
    void raise(KeepReason reason) {
      int want = reason.ordinal();
      while (true) {
        int old = mark.get();
        if (want <= old || mark.compareAndSet(old, want)) {
          return;
        }
      }
    }

    KeepReason mark() {
      return KeepReason.values()[mark.get()];
    }

    /** Ends the span at now: its data joins the part's spans, unless the part is full. */
    private void finishLocked(Span span, Instant now) {
      open.remove(span);
      SpanData data = span.finish(now, dropped > 0);
      if (!span.isRoot() && spans.size() >= tracer.maxSpans) {
        dropped++;
        return;
      }
      spans.add(data);
    }

    /** Ends the span and, first, every span still open beneath it; returns their names. */
    List<String> endLocked(Span span, Instant now) {
      List<Span> beneath = new ArrayList<>();
      for (Span other : open) {
        if (other != span && other.under(span)) {
          beneath.add(other);
        }
      }
      List<String> left = new ArrayList<>(beneath.size());
      for (Span other : beneath) {
        left.add(other.nameLocked());
        finishLocked(other, now);
      }
      finishLocked(span, now);
      return left;
    }

    /** Decides the spans held so far and empties the part of them. */
    Decision takeLocked(KeepReason reason, List<SpanData> into) {
      Decision decision = new Decision(reason, spans.size(), dropped);
      into.addAll(spans);
      spans = new ArrayList<>();
      dropped = 0;
      return decision;
    }

    /** The keep rule: an error, then slowness (known only for the root), then the mark. */
    KeepReason reasonLocked(Duration rootLasted, boolean rootEnded) {
      if (failed) {
        return KeepReason.ERROR;
      }
      Duration slow = tracer.slow;
      if (rootEnded && slow.isPositive() && rootLasted.compareTo(slow) >= 0 && !stream) {
        return KeepReason.SLOW;
      }
      return mark();
    }

    boolean agedLocked(Instant now) {
      return Duration.between(groupStart, now).compareTo(tracer.maxPartAge) >= 0;
    }
  }
}
