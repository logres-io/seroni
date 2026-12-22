package io.logres.seroni.workflow;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * Immutable descriptor of a durable workflow type, declaring its input, state data, and output
 * Java types along with version, initial state, business stages, limits, and retention policy.
 *
 * @param <I> workflow input type
 * @param <D> workflow state data type persisted between transitions
 * @param <O> workflow terminal output type
 */
public final class WorkflowKind<I, D, O> {

  /** The most committed transitions a run may make unless the kind says otherwise. */
  public static final int DEFAULT_MAX_TRANSITIONS = 256;

  private static final int MIN_MAX_TRANSITIONS = 1;
  private static final int MAX_MAX_TRANSITIONS = 10_000;
  private static final Pattern NAME_PATTERN = Pattern.compile("^[a-z][a-z0-9-]{0,62}$");

  private final String name;
  private final Class<I> inputType;
  private final Class<D> dataType;
  private final Class<O> outputType;
  private final StateName initialState;
  private final int version;
  private final String description;
  private final List<Stage> stages;
  private final int maxActive;
  private final @Nullable Duration timeLimit;
  private final int maxTransitions;
  private final boolean purgeWhenFinished;
  private final boolean allowOperatorSignal;

  private WorkflowKind(Builder<I, D, O> b) {
    if (!NAME_PATTERN.matcher(b.name).matches()) {
      throw new IllegalArgumentException(
          "workflow kind name must match [a-z][a-z0-9-]{0,62}: " + b.name);
    }
    if (b.version < 1) {
      throw new IllegalArgumentException("workflow version must be >= 1");
    }
    if (b.maxActive < 0) {
      throw new IllegalArgumentException("workflow maxActive must be >= 0");
    }
    if (b.maxTransitions < MIN_MAX_TRANSITIONS || b.maxTransitions > MAX_MAX_TRANSITIONS) {
      throw new IllegalArgumentException(
          "workflow maxTransitions must be " + MIN_MAX_TRANSITIONS + " to " + MAX_MAX_TRANSITIONS);
    }
    if (b.timeLimit != null && (b.timeLimit.isZero() || b.timeLimit.isNegative())) {
      throw new IllegalArgumentException("workflow timeLimit must be positive");
    }
    this.name = b.name;
    this.inputType = Objects.requireNonNull(b.inputType, "inputType");
    this.dataType = Objects.requireNonNull(b.dataType, "dataType");
    this.outputType = Objects.requireNonNull(b.outputType, "outputType");
    this.initialState = Objects.requireNonNull(b.initialState, "initialState is required");
    this.version = b.version;
    this.description = b.description;
    this.stages = List.copyOf(b.stages);
    this.maxActive = b.maxActive;
    this.timeLimit = b.timeLimit;
    this.maxTransitions = b.maxTransitions;
    this.purgeWhenFinished = b.purgeWhenFinished;
    this.allowOperatorSignal = b.allowOperatorSignal;
  }

  /** Starts building a new workflow kind. */
  public static <I, D, O> Builder<I, D, O> builder(
      String name, Class<I> inputType, Class<D> dataType, Class<O> outputType) {
    return new Builder<>(name, inputType, dataType, outputType);
  }

  public String name() {
    return name;
  }

  public Class<I> inputType() {
    return inputType;
  }

  public Class<D> dataType() {
    return dataType;
  }

  public Class<O> outputType() {
    return outputType;
  }

  public StateName initialState() {
    return initialState;
  }

  public int version() {
    return version;
  }

  public String description() {
    return description;
  }

  public List<Stage> stages() {
    return stages;
  }

  public int maxActive() {
    return maxActive;
  }

  public @Nullable Duration timeLimit() {
    return timeLimit;
  }

  /** The most transitions a run of this kind may commit; one more fails the run {@code MAX_TRANSITIONS_EXCEEDED}. */
  public int maxTransitions() {
    return maxTransitions;
  }

  public boolean purgeWhenFinished() {
    return purgeWhenFinished;
  }

  public boolean allowOperatorSignal() {
    return allowOperatorSignal;
  }

  /**
   * Completes the workflow successfully with {@code output} and optional final {@code data}, like
   * {@link Transition#complete}, but checks {@code output} against this kind's output type {@code O}
   * when the code compiles; the static {@code Transition.complete} takes any object and does not
   * (workflows contract section 4, item 8).
   *
   * @param output the run's output
   * @param data the final state data, or null to keep the current
   * @return the transition
   */
  public Transition.Complete<D> complete(@Nullable O output, @Nullable D data) {
    return Transition.complete(output, data);
  }

  /** Builder for {@link WorkflowKind}. */
  public static final class Builder<I, D, O> {
    private final String name;
    private final Class<I> inputType;
    private final Class<D> dataType;
    private final Class<O> outputType;
    private @Nullable StateName initialState;
    private int version = 1;
    private String description = "";
    private final List<Stage> stages = new ArrayList<>();
    private int maxActive = 1000;
    private @Nullable Duration timeLimit;
    private int maxTransitions = DEFAULT_MAX_TRANSITIONS;
    private boolean purgeWhenFinished;
    private boolean allowOperatorSignal;

    private Builder(String name, Class<I> inputType, Class<D> dataType, Class<O> outputType) {
      this.name = name;
      this.inputType = inputType;
      this.dataType = dataType;
      this.outputType = outputType;
    }

    public Builder<I, D, O> initialState(String state) {
      this.initialState = StateName.of(state);
      return this;
    }

    public Builder<I, D, O> initialState(StateName state) {
      this.initialState = state;
      return this;
    }

    public Builder<I, D, O> version(int version) {
      this.version = version;
      return this;
    }

    public Builder<I, D, O> description(String description) {
      this.description = description;
      return this;
    }

    public Builder<I, D, O> stages(Stage... stages) {
      for (Stage st : stages) {
        this.stages.add(Objects.requireNonNull(st, "stage"));
      }
      return this;
    }

    public Builder<I, D, O> maxActive(int maxActive) {
      this.maxActive = maxActive;
      return this;
    }

    public Builder<I, D, O> timeLimit(Duration timeLimit) {
      this.timeLimit = timeLimit;
      return this;
    }

    /** Caps the committed transitions of a run (1 to 10000, default 256) to stop an accidental loop. */
    public Builder<I, D, O> maxTransitions(int maxTransitions) {
      this.maxTransitions = maxTransitions;
      return this;
    }

    /**
     * Whether a run loses its input, data, output, pinned flags and signal payloads in the
     * transaction that ends it, however it ends: completed, failed or cancelled. An operator cannot
     * retry such a run.
     */
    public Builder<I, D, O> purgeWhenFinished(boolean purge) {
      this.purgeWhenFinished = purge;
      return this;
    }

    public Builder<I, D, O> allowOperatorSignal(boolean allow) {
      this.allowOperatorSignal = allow;
      return this;
    }

    public WorkflowKind<I, D, O> build() {
      return new WorkflowKind<>(this);
    }
  }
}
