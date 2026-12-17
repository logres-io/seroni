package io.logres.seroni.flowcatalyst.processmanager;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * Immutable decision returned by a Process Manager transition handler, serialized to the
 * FlowCatalyst {@code DecisionResponse} wire contract ({@code docs/contracts/process-managers.md}
 * section 5.2).
 */
@JsonInclude(JsonInclude.Include.NON_EMPTY)
public final class ProcessDecision<S> {

  public enum Outcome {
    TRANSITION,
    NO_OP,
    DEFER,
    FAIL
  }

  public record JobOutput(
      String code,
      @Nullable String messageGroup,
      @Nullable String idempotencyKeySuffix,
      @Nullable Instant scheduledFor,
      @Nullable Object payload) {}

  public record EventOutput(String eventType, @Nullable String subject, @Nullable Object data) {}

  public record TimeoutOverride(String after, @Nullable String label) {}

  private final Outcome outcome;
  private final @Nullable String nextState;
  private final @Nullable S data;
  private final Map<String, String> bindKeys;
  private final List<String> setFlags;
  private final Map<String, String> attributes;
  private final List<JobOutput> dispatchJobs;
  private final List<EventOutput> events;
  private final @Nullable TimeoutOverride timeout;
  private final int delaySeconds;
  private final @Nullable String reason;
  private final @Nullable String errorCode;
  private final @Nullable String message;

  private ProcessDecision(
      Outcome outcome,
      @Nullable String nextState,
      @Nullable S data,
      Map<String, String> bindKeys,
      List<String> setFlags,
      Map<String, String> attributes,
      List<JobOutput> dispatchJobs,
      List<EventOutput> events,
      @Nullable TimeoutOverride timeout,
      int delaySeconds,
      @Nullable String reason,
      @Nullable String errorCode,
      @Nullable String message) {
    this.outcome = outcome;
    this.nextState = nextState;
    this.data = data;
    this.bindKeys = Map.copyOf(bindKeys);
    this.setFlags = List.copyOf(setFlags);
    this.attributes = Map.copyOf(attributes);
    this.dispatchJobs = List.copyOf(dispatchJobs);
    this.events = List.copyOf(events);
    this.timeout = timeout;
    this.delaySeconds = delaySeconds;
    this.reason = reason;
    this.errorCode = errorCode;
    this.message = message;
  }

  public static <S> Builder<S> goTo(String nextState, @Nullable S data) {
    Objects.requireNonNull(nextState, "nextState");
    return new Builder<>(nextState, data);
  }

  public static <S> ProcessDecision<S> noOp() {
    return new ProcessDecision<>(
        Outcome.NO_OP, null, null, Map.of(), List.of(), Map.of(), List.of(), List.of(), null, 0,
        null, null, null);
  }

  public static <S> ProcessDecision<S> defer(Duration delay, @Nullable String reason) {
    int secs = (int) Math.max(1, Objects.requireNonNull(delay, "delay").toSeconds());
    return new ProcessDecision<>(
        Outcome.DEFER, null, null, Map.of(), List.of(), Map.of(), List.of(), List.of(), null, secs,
        reason, null, null);
  }

  public static <S> ProcessDecision<S> fail(String errorCode, @Nullable String message) {
    Objects.requireNonNull(errorCode, "errorCode");
    return new ProcessDecision<>(
        Outcome.FAIL, null, null, Map.of(), List.of(), Map.of(), List.of(), List.of(), null, 0,
        null, errorCode, message);
  }

  public Outcome outcome() { return outcome; }
  public @Nullable String nextState() { return nextState; }
  public @Nullable S data() { return data; }
  public Map<String, String> bindKeys() { return bindKeys; }
  public List<String> setFlags() { return setFlags; }
  public Map<String, String> attributes() { return attributes; }
  public List<JobOutput> dispatchJobs() { return dispatchJobs; }
  public List<EventOutput> events() { return events; }
  public @Nullable TimeoutOverride timeout() { return timeout; }
  public int delaySeconds() { return delaySeconds; }
  public @Nullable String reason() { return reason; }
  public @Nullable String errorCode() { return errorCode; }
  public @Nullable String message() { return message; }

  Map<String, Object> toWireMap(ObjectMapper mapper) {
    Map<String, Object> out = new LinkedHashMap<>();
    out.put("outcome", outcome.name());
    if (nextState != null) {
      out.put("nextState", nextState);
    }
    if (data != null) {
      out.put("data", mapper.valueToTree(data));
    }
    if (!bindKeys.isEmpty()) {
      out.put("bindKeys", bindKeys);
    }
    if (!setFlags.isEmpty()) {
      out.put("setFlags", setFlags);
    }
    if (!attributes.isEmpty()) {
      out.put("attributes", attributes);
    }
    if (!dispatchJobs.isEmpty()) {
      List<Map<String, Object>> jobs = new ArrayList<>(dispatchJobs.size());
      for (JobOutput j : dispatchJobs) {
        Map<String, Object> jm = new LinkedHashMap<>();
        jm.put("code", j.code());
        if (j.messageGroup() != null && !j.messageGroup().isEmpty()) {
          jm.put("messageGroup", j.messageGroup());
        }
        if (j.idempotencyKeySuffix() != null && !j.idempotencyKeySuffix().isEmpty()) {
          jm.put("idempotencyKeySuffix", j.idempotencyKeySuffix());
        }
        if (j.scheduledFor() != null) {
          jm.put("scheduledFor", j.scheduledFor().toString());
        }
        if (j.payload() != null) {
          JsonNode p = j.payload() instanceof JsonNode jn ? jn : mapper.valueToTree(j.payload());
          jm.put("payload", p);
        }
        jobs.add(jm);
      }
      out.put("dispatchJobs", jobs);
    }
    if (!events.isEmpty()) {
      List<Map<String, Object>> evs = new ArrayList<>(events.size());
      for (EventOutput e : events) {
        Map<String, Object> em = new LinkedHashMap<>();
        em.put("eventType", e.eventType());
        if (e.subject() != null && !e.subject().isEmpty()) {
          em.put("subject", e.subject());
        }
        if (e.data() != null) {
          em.put("data", mapper.valueToTree(e.data()));
        }
        evs.add(em);
      }
      out.put("events", evs);
    }
    if (timeout != null) {
      Map<String, Object> tm = new LinkedHashMap<>();
      tm.put("after", timeout.after());
      if (timeout.label() != null) {
        tm.put("label", timeout.label());
      }
      out.put("timeout", tm);
    }
    if (delaySeconds > 0) {
      out.put("delaySeconds", delaySeconds);
    }
    if (reason != null) {
      out.put("reason", reason);
    }
    if (errorCode != null) {
      out.put("errorCode", errorCode);
    }
    if (message != null) {
      out.put("message", message);
    }
    return out;
  }

  public static final class Builder<S> {
    private final String nextState;
    private final @Nullable S data;
    private final Map<String, String> bindKeys = new LinkedHashMap<>();
    private final List<String> setFlags = new ArrayList<>();
    private final Map<String, String> attributes = new LinkedHashMap<>();
    private final List<JobOutput> dispatchJobs = new ArrayList<>();
    private final List<EventOutput> events = new ArrayList<>();
    private @Nullable TimeoutOverride timeout;

    private Builder(String nextState, @Nullable S data) {
      this.nextState = nextState;
      this.data = data;
    }

    public Builder<S> bindKey(String key, String value) {
      bindKeys.put(Objects.requireNonNull(key, "key"), Objects.requireNonNull(value, "value"));
      return this;
    }

    public Builder<S> setFlag(String flag) {
      setFlags.add(Objects.requireNonNull(flag, "flag"));
      return this;
    }

    public Builder<S> attribute(String name, String value) {
      attributes.put(Objects.requireNonNull(name, "name"), Objects.requireNonNull(value, "value"));
      return this;
    }

    public Builder<S> dispatch(String code, Object payload) {
      return dispatch(code, payload, null, null, null);
    }

    public Builder<S> dispatch(String code, Object payload, @Nullable String messageGroup) {
      return dispatch(code, payload, messageGroup, null, null);
    }

    public Builder<S> dispatch(
        String code,
        Object payload,
        @Nullable String messageGroup,
        @Nullable String idempotencyKeySuffix,
        @Nullable Instant scheduledFor) {
      dispatchJobs.add(
          new JobOutput(
              Objects.requireNonNull(code, "code"),
              messageGroup,
              idempotencyKeySuffix,
              scheduledFor,
              payload));
      return this;
    }

    public Builder<S> emitEvent(String eventType, @Nullable String subject, Object data) {
      events.add(new EventOutput(Objects.requireNonNull(eventType, "eventType"), subject, data));
      return this;
    }

    public Builder<S> timeout(Duration after, @Nullable String label) {
      this.timeout = new TimeoutOverride(formatGoDuration(Objects.requireNonNull(after, "after")), label);
      return this;
    }

    public ProcessDecision<S> build() {
      return new ProcessDecision<>(
          Outcome.TRANSITION,
          nextState,
          data,
          bindKeys,
          setFlags,
          attributes,
          dispatchJobs,
          events,
          timeout,
          0,
          null,
          null,
          null);
    }
  }

  static String formatGoDuration(Duration d) {
    long totalSeconds = d.toSeconds();
    if (totalSeconds <= 0) {
      return "1s";
    }
    if (totalSeconds % 3600 == 0) {
      return (totalSeconds / 3600) + "h";
    }
    if (totalSeconds % 60 == 0) {
      return (totalSeconds / 60) + "m";
    }
    return totalSeconds + "s";
  }
}
