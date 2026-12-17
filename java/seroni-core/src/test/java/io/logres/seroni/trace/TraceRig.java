package io.logres.seroni.trace;

import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

/**
 * A tracer with a clock the test moves and everything it handed over. Published in the test-jar
 * for the modules that test their spans.
 */
public final class TraceRig {

  /** The instant every rig starts at. */
  public static final Instant START = Instant.parse("2026-12-03T09:00:00Z");

  private final Object lock = new Object();
  private Instant now = START;
  private final List<List<SpanData>> kept = new ArrayList<>();
  private final List<Decision> decisions = new ArrayList<>();
  private final Tracer tracer;

  private TraceRig(Consumer<Tracer.Builder> set, boolean sink) {
    InstantSource clock =
        () -> {
          synchronized (lock) {
            return now;
          }
        };
    Tracer.Builder b =
        Tracer.builder(clock)
            .ids(TraceIds.seeded(1))
            .decided(
                d -> {
                  synchronized (lock) {
                    decisions.add(d);
                  }
                });
    if (sink) {
      b.sink(
          spans -> {
            synchronized (lock) {
              kept.add(List.copyOf(spans));
            }
          });
    }
    set.accept(b);
    this.tracer = b.build();
  }

  /**
   * A rig with a share of zero and no slow rule.
   *
   * @return the rig
   */
  public static TraceRig create() {
    return new TraceRig(b -> {}, true);
  }

  /**
   * A rig with other options.
   *
   * @param set changes the tracer's options
   * @return the rig
   */
  public static TraceRig create(Consumer<Tracer.Builder> set) {
    return new TraceRig(set, true);
  }

  /**
   * A rig that keeps every trace: a share of one.
   *
   * @return the rig
   */
  public static TraceRig keepingAll() {
    return new TraceRig(b -> b.ratio(1), true);
  }

  /**
   * A rig whose tracer has no sink, as with {@code tracing.exporter: none}.
   *
   * @param set changes the tracer's options
   * @return the rig
   */
  public static TraceRig withoutSink(Consumer<Tracer.Builder> set) {
    return new TraceRig(set, false);
  }

  /**
   * The tracer.
   *
   * @return the tracer
   */
  public Tracer tracer() {
    return tracer;
  }

  /**
   * The rig's clock, for code that needs the same one.
   *
   * @return the clock
   */
  public InstantSource clock() {
    return () -> {
      synchronized (lock) {
        return now;
      }
    };
  }

  /**
   * Moves the clock.
   *
   * @param by how far
   */
  public void advance(Duration by) {
    synchronized (lock) {
      now = now.plus(by);
    }
  }

  /**
   * Every decision so far.
   *
   * @return the decisions in order
   */
  public List<Decision> decisions() {
    synchronized (lock) {
      return List.copyOf(decisions);
    }
  }

  /**
   * The reasons of every decision so far.
   *
   * @return the reasons in order
   */
  public List<KeepReason> reasons() {
    return decisions().stream().map(Decision::reason).toList();
  }

  /**
   * The kept parts so far.
   *
   * @return the spans of each kept part, in the order they ended
   */
  public List<List<SpanData>> kept() {
    synchronized (lock) {
      return List.copyOf(kept);
    }
  }

  /**
   * Every kept span so far.
   *
   * @return the spans in the order they were handed over
   */
  public List<SpanData> spans() {
    List<SpanData> out = new ArrayList<>();
    for (List<SpanData> part : kept()) {
      out.addAll(part);
    }
    return out;
  }

  /**
   * The one decision made; fails when there is not exactly one.
   *
   * @return the decision
   */
  public Decision onlyDecision() {
    List<Decision> all = decisions();
    if (all.size() != 1 || kept().size() > 1) {
      throw new AssertionError(all.size() + " decisions and " + kept().size() + " kept parts, want one decision");
    }
    return all.get(0);
  }

  /**
   * The first kept span with that name.
   *
   * @param name the span's name
   * @return the span
   */
  public SpanData named(String name) {
    for (SpanData s : spans()) {
      if (s.name().equals(name)) {
        return s;
      }
    }
    throw new AssertionError("no kept span is named " + name + "; kept: " + spans().stream().map(SpanData::name).toList());
  }

  /**
   * The value of a string attribute.
   *
   * @param span the span
   * @param key the attribute's key
   * @return the value, or null when the span has no string attribute with that key
   */
  public static String str(SpanData span, String key) {
    return span.attr(key) instanceof Attr.Str s ? s.value() : null;
  }

  /**
   * The value of an integer attribute.
   *
   * @param span the span
   * @param key the attribute's key
   * @return the value, or null when the span has no integer attribute with that key
   */
  public static Long integer(SpanData span, String key) {
    return span.attr(key) instanceof Attr.Int n ? n.value() : null;
  }
}
