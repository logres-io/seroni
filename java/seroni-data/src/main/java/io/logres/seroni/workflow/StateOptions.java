package io.logres.seroni.workflow;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import org.jspecify.annotations.Nullable;

/** Per-state options declared alongside a {@code txState}, {@code externalState}, or {@code waitState}. */
public final class StateOptions {

  public static final int MAX_STEP_RETRIES = 20;
  public static final Duration DEFAULT_STEP_TIMEOUT = Duration.ofSeconds(30);
  public static final Duration MAX_STEP_TIMEOUT = Duration.ofMinutes(10);

  private final String label;
  private final String stage;
  private final List<StateName> transitionsTo;
  private final @Nullable StateName timeoutTarget;
  private final @Nullable StateName errorTarget;
  private final int maxAttempts;
  private final List<Duration> backoff;
  private final Duration stepTimeout;
  private final boolean terminal;

  private StateOptions(Builder b) {
    this.label = b.label;
    this.stage = b.stage;
    this.transitionsTo = List.copyOf(b.transitionsTo);
    this.timeoutTarget = b.timeoutTarget;
    this.errorTarget = b.errorTarget;
    this.maxAttempts = b.maxAttempts;
    this.backoff = List.copyOf(b.backoff);
    this.stepTimeout = b.stepTimeout;
    this.terminal = b.terminal;
  }

  /** Starts building options for a state. */
  public static Builder builder() {
    return new Builder();
  }

  public String label() {
    return label;
  }

  public String stage() {
    return stage;
  }

  public List<StateName> transitionsTo() {
    return transitionsTo;
  }

  public @Nullable StateName timeoutTarget() {
    return timeoutTarget;
  }

  public @Nullable StateName errorTarget() {
    return errorTarget;
  }

  public int maxAttempts() {
    return maxAttempts;
  }

  public List<Duration> backoff() {
    return backoff;
  }

  public Duration stepTimeout() {
    return stepTimeout;
  }

  public boolean terminal() {
    return terminal;
  }

  Duration backoffFor(int attempt) {
    if (backoff.isEmpty()) {
      return Duration.ofSeconds(10);
    }
    int idx = Math.max(attempt - 1, 0);
    if (idx >= backoff.size()) {
      return backoff.getLast();
    }
    return backoff.get(idx);
  }

  /** Builder for {@link StateOptions}. */
  public static final class Builder {
    private String label = "";
    private String stage = "";
    private final List<StateName> transitionsTo = new ArrayList<>();
    private @Nullable StateName timeoutTarget;
    private @Nullable StateName errorTarget;
    private int maxAttempts = 1;
    private List<Duration> backoff =
        List.of(Duration.ofSeconds(5), Duration.ofSeconds(30), Duration.ofMinutes(2));
    private Duration stepTimeout = DEFAULT_STEP_TIMEOUT;
    private boolean terminal;

    private Builder() {}

    public Builder label(String label) {
      this.label = label;
      return this;
    }

    public Builder stage(String stage) {
      this.stage = stage;
      return this;
    }

    public Builder transitionsTo(String... targets) {
      for (String t : targets) {
        this.transitionsTo.add(StateName.of(t));
      }
      return this;
    }

    public Builder transitionsTo(StateName... targets) {
      for (StateName t : targets) {
        this.transitionsTo.add(t);
      }
      return this;
    }

    public Builder timeoutTarget(String target) {
      this.timeoutTarget = StateName.of(target);
      return this;
    }

    public Builder onPermanentFailure(String target) {
      this.errorTarget = StateName.of(target);
      return this;
    }

    public Builder retries(int maxAttempts) {
      this.maxAttempts = maxAttempts;
      return this;
    }

    public Builder backoff(Duration... delays) {
      this.backoff = List.of(delays);
      return this;
    }

    public Builder stepTimeout(Duration timeout) {
      this.stepTimeout = timeout;
      return this;
    }

    public Builder terminal() {
      this.terminal = true;
      return this;
    }

    public StateOptions build() {
      return new StateOptions(this);
    }
  }
}
