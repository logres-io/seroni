package io.logres.seroni.workflow;

import io.logres.seroni.usecase.DomainEvent;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/**
 * Result returned by a workflow state or signal handler, specifying the next state, updated state
 * data, optional searchable attributes, and optional domain events to emit atomically.
 *
 * @param <D> workflow state data type
 */
public sealed interface Transition<D>
    permits Transition.Goto,
        Transition.Sleep,
        Transition.SleepUntil,
        Transition.Complete,
        Transition.Fail {

  /** Searchable attribute key-value updates persisted with this transition. */
  Map<String, String> attributes();

  /** Domain events written to the outbox atomically with this transition. */
  List<DomainEvent> events();

  /** Returns a copy with an additional searchable attribute ({@code fw_workflow_attributes}). */
  Transition<D> withAttr(String key, String value);

  /** Returns a copy emitting an additional domain event atomically with this transition. */
  Transition<D> withEvent(DomainEvent event);

  /** Immediately transitions to {@code next} with updated {@code data}. */
  static <D> Goto<D> goTo(String next, D data) {
    return new Goto<>(StateName.of(next), data, Map.of(), List.of());
  }

  /** Immediately transitions to {@code next} with updated {@code data}. */
  static <D> Goto<D> goTo(StateName next, D data) {
    return new Goto<>(next, data, Map.of(), List.of());
  }

  /** Sleeps for {@code delay} and then wakes directly in {@code next}. */
  static <D> Sleep<D> sleep(Duration delay, String next, D data) {
    return new Sleep<>(delay, StateName.of(next), data, Map.of(), List.of());
  }

  /** Sleeps until {@code wakeAt} and then wakes directly in {@code next}. */
  static <D> SleepUntil<D> sleepUntil(Instant wakeAt, String next, D data) {
    return new SleepUntil<>(wakeAt, StateName.of(next), data, Map.of(), List.of());
  }

  /** Completes the workflow successfully with {@code output} and optional final {@code data}. */
  static <D> Complete<D> complete(@Nullable Object output, @Nullable D data) {
    return new Complete<>(output, data, Map.of(), List.of());
  }

  /** Terminates the workflow as {@link RunState#FAILED}. */
  static <D> Fail<D> fail(String errorCode, String message, @Nullable D data) {
    return new Fail<>(errorCode, message, data, Map.of(), List.of());
  }

  /** Transition to another declared state immediately. */
  record Goto<D>(
      StateName next, D data, Map<String, String> attributes, List<DomainEvent> events)
      implements Transition<D> {

    public Goto {
      Objects.requireNonNull(next, "next");
      attributes = Map.copyOf(attributes);
      events = List.copyOf(events);
    }

    @Override
    public Goto<D> withAttr(String key, String value) {
      return new Goto<>(next, data, addAttr(attributes, key, value), events);
    }

    @Override
    public Goto<D> withEvent(DomainEvent event) {
      return new Goto<>(next, data, attributes, addEvent(events, event));
    }
  }

  /** Durable sleep for a relative duration before entering {@code next}. */
  record Sleep<D>(
      Duration delay,
      StateName next,
      D data,
      Map<String, String> attributes,
      List<DomainEvent> events)
      implements Transition<D> {

    public Sleep {
      Objects.requireNonNull(delay, "delay");
      if (delay.isNegative()) {
        throw new IllegalArgumentException("sleep delay must not be negative");
      }
      Objects.requireNonNull(next, "next");
      attributes = Map.copyOf(attributes);
      events = List.copyOf(events);
    }

    @Override
    public Sleep<D> withAttr(String key, String value) {
      return new Sleep<>(delay, next, data, addAttr(attributes, key, value), events);
    }

    @Override
    public Sleep<D> withEvent(DomainEvent event) {
      return new Sleep<>(delay, next, data, attributes, addEvent(events, event));
    }
  }

  /** Durable sleep until an absolute UTC instant before entering {@code next}. */
  record SleepUntil<D>(
      Instant wakeAt,
      StateName next,
      D data,
      Map<String, String> attributes,
      List<DomainEvent> events)
      implements Transition<D> {

    public SleepUntil {
      Objects.requireNonNull(wakeAt, "wakeAt");
      Objects.requireNonNull(next, "next");
      attributes = Map.copyOf(attributes);
      events = List.copyOf(events);
    }

    @Override
    public SleepUntil<D> withAttr(String key, String value) {
      return new SleepUntil<>(wakeAt, next, data, addAttr(attributes, key, value), events);
    }

    @Override
    public SleepUntil<D> withEvent(DomainEvent event) {
      return new SleepUntil<>(wakeAt, next, data, attributes, addEvent(events, event));
    }
  }

  /** Terminal success transition. */
  record Complete<D>(
      @Nullable Object output,
      @Nullable D data,
      Map<String, String> attributes,
      List<DomainEvent> events)
      implements Transition<D> {

    public Complete {
      attributes = Map.copyOf(attributes);
      events = List.copyOf(events);
    }

    @Override
    public Complete<D> withAttr(String key, String value) {
      return new Complete<>(output, data, addAttr(attributes, key, value), events);
    }

    @Override
    public Complete<D> withEvent(DomainEvent event) {
      return new Complete<>(output, data, attributes, addEvent(events, event));
    }
  }

  /** Terminal business failure transition. */
  record Fail<D>(
      String errorCode,
      String message,
      @Nullable D data,
      Map<String, String> attributes,
      List<DomainEvent> events)
      implements Transition<D> {

    public Fail {
      if (errorCode.isBlank()) {
        throw new IllegalArgumentException("errorCode must not be blank");
      }
      Objects.requireNonNull(message, "message");
      attributes = Map.copyOf(attributes);
      events = List.copyOf(events);
    }

    @Override
    public Fail<D> withAttr(String key, String value) {
      return new Fail<>(errorCode, message, data, addAttr(attributes, key, value), events);
    }

    @Override
    public Fail<D> withEvent(DomainEvent event) {
      return new Fail<>(errorCode, message, data, attributes, addEvent(events, event));
    }
  }

  private static Map<String, String> addAttr(Map<String, String> existing, String key, String value) {
    if (key.isBlank() || key.length() > 64) {
      throw new IllegalArgumentException("attribute key must be 1 to 64 non-blank characters");
    }
    if (value.length() > 255) {
      throw new IllegalArgumentException("attribute value must be at most 255 characters");
    }
    Map<String, String> copy = new LinkedHashMap<>(existing);
    copy.put(key, value);
    return copy;
  }

  private static List<DomainEvent> addEvent(List<DomainEvent> existing, DomainEvent event) {
    List<DomainEvent> copy = new ArrayList<>(existing.size() + 1);
    copy.addAll(existing);
    copy.add(Objects.requireNonNull(event, "event"));
    return copy;
  }
}
