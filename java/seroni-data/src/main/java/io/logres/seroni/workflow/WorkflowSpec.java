package io.logres.seroni.workflow;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.BiFunction;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;

/**
 * Explicit finite-state-machine definition for a {@link WorkflowKind}. Validates graph integrity at
 * registration and generates deterministic Mermaid {@code stateDiagram-v2} diagrams matching {@code
 * conformance/workflows/mermaid.json}.
 *
 * @param <I> input type
 * @param <D> persisted state data type
 * @param <O> terminal output type
 */
public final class WorkflowSpec<I, D, O> {

  /** Transactional state handler. */
  @FunctionalInterface
  public interface TxHandler<D> {
    Transition<D> handle(TxContext<D> ctx) throws Exception;
  }

  /** External (non-transactional) state handler. */
  @FunctionalInterface
  public interface ExternalHandler<D> {
    Transition<D> handle(ExternalContext<D> ctx) throws Exception;
  }

  record StateDef<D>(
      StateName name,
      StateKind kind,
      StateOptions options,
      @Nullable TxHandler<D> txHandler,
      @Nullable ExternalHandler<D> externalHandler,
      @Nullable BiFunction<RunMeta, D, WaitSpec<D>> waitBuilder) {

    boolean allowsTarget(StateName target, boolean isTimeout, boolean isError) {
      if (isTimeout && target.equals(options.timeoutTarget())) {
        return true;
      }
      if (isError && target.equals(options.errorTarget())) {
        return true;
      }
      return options.transitionsTo().contains(target);
    }
  }

  private final WorkflowKind<I, D, O> kind;
  private final Function<I, D> initData;
  private final Map<StateName, StateDef<D>> states = new LinkedHashMap<>();
  private final List<StateName> stateOrder = new ArrayList<>();
  private final List<String> buildProblems = new ArrayList<>();

  private WorkflowSpec(WorkflowKind<I, D, O> kind, Function<I, D> initData) {
    this.kind = Objects.requireNonNull(kind, "kind");
    this.initData = Objects.requireNonNull(initData, "initData");
  }

  /** Begins defining states for {@code kind}. */
  public static <I, D, O> WorkflowSpec<I, D, O> define(
      WorkflowKind<I, D, O> kind, Function<I, D> initData) {
    return new WorkflowSpec<>(kind, initData);
  }

  /** Declares a transactional state ({@link StateKind#TX}). */
  public WorkflowSpec<I, D, O> txState(
      String name, TxHandler<D> handler, StateOptions options) {
    return addState(
        StateName.of(name),
        StateKind.TX,
        Objects.requireNonNull(options, "options"),
        Objects.requireNonNull(handler, "handler"),
        null,
        null);
  }

  /** Declares an external side-effect state ({@link StateKind#EXTERNAL}). */
  public WorkflowSpec<I, D, O> externalState(
      String name, ExternalHandler<D> handler, StateOptions options) {
    return addState(
        StateName.of(name),
        StateKind.EXTERNAL,
        Objects.requireNonNull(options, "options"),
        null,
        Objects.requireNonNull(handler, "handler"),
        null);
  }

  /** Declares a wait state ({@link StateKind#WAIT}) listening for typed signals and/or timeout. */
  public WorkflowSpec<I, D, O> waitState(
      String name, BiFunction<RunMeta, D, WaitSpec<D>> waitBuilder, StateOptions options) {
    return addState(
        StateName.of(name),
        StateKind.WAIT,
        Objects.requireNonNull(options, "options"),
        null,
        null,
        Objects.requireNonNull(waitBuilder, "waitBuilder"));
  }

  private WorkflowSpec<I, D, O> addState(
      StateName name,
      StateKind stateKind,
      StateOptions options,
      @Nullable TxHandler<D> txHandler,
      @Nullable ExternalHandler<D> extHandler,
      @Nullable BiFunction<RunMeta, D, WaitSpec<D>> waitBuilder) {
    if (states.containsKey(name)) {
      buildProblems.add("workflow \"" + kind.name() + "\": duplicate state \"" + name + "\"");
      return this;
    }
    states.put(name, new StateDef<>(name, stateKind, options, txHandler, extHandler, waitBuilder));
    stateOrder.add(name);
    return this;
  }

  public WorkflowKind<I, D, O> kind() {
    return kind;
  }

  D initData(I input) {
    return initData.apply(input);
  }

  @Nullable StateDef<D> state(StateName name) {
    return states.get(name);
  }

  List<StateName> stateOrder() {
    return stateOrder;
  }

  /** Validates the workflow graph and returns all structural problems (empty when valid). */
  public List<String> validate() {
    List<String> probs = new ArrayList<>(buildProblems);
    if (states.isEmpty()) {
      probs.add("workflow \"" + kind.name() + "\": at least one state is required");
      return probs;
    }
    if (!states.containsKey(kind.initialState())) {
      probs.add(
          "workflow \""
              + kind.name()
              + "\": initial state \""
              + kind.initialState()
              + "\" is not defined");
    }

    Set<String> stageKeys = new HashSet<>();
    for (Stage st : kind.stages()) {
      if (!stageKeys.add(st.key())) {
        probs.add("workflow \"" + kind.name() + "\": duplicate stage key \"" + st.key() + "\"");
      }
    }

    for (StateName name : stateOrder) {
      StateDef<D> sd = states.get(name);
      if (sd == null) {
        continue;
      }
      StateOptions opts = sd.options();
      if (opts.maxAttempts() < 1 || opts.maxAttempts() > StateOptions.MAX_STEP_RETRIES) {
        probs.add(
            "workflow \""
                + kind.name()
                + "\" state \""
                + name
                + "\": retries must be 1.."
                + StateOptions.MAX_STEP_RETRIES);
      }
      if (opts.stepTimeout().isZero()
          || opts.stepTimeout().isNegative()
          || opts.stepTimeout().compareTo(StateOptions.MAX_STEP_TIMEOUT) > 0) {
        probs.add(
            "workflow \""
                + kind.name()
                + "\" state \""
                + name
                + "\": stepTimeout must be >0 and <= "
                + StateOptions.MAX_STEP_TIMEOUT);
      }
      if (!opts.stage().isEmpty() && !stageKeys.isEmpty() && !stageKeys.contains(opts.stage())) {
        probs.add(
            "workflow \""
                + kind.name()
                + "\" state \""
                + name
                + "\": stage \""
                + opts.stage()
                + "\" is not declared in stages");
      }
      boolean hasOutgoing =
          !opts.transitionsTo().isEmpty()
              || opts.timeoutTarget() != null
              || opts.errorTarget() != null;
      if (!hasOutgoing && !opts.terminal()) {
        probs.add(
            "workflow \""
                + kind.name()
                + "\" state \""
                + name
                + "\": must declare transitionsTo or terminal");
      }
      for (StateName target : opts.transitionsTo()) {
        if (!states.containsKey(target)) {
          probs.add(
              "workflow \""
                  + kind.name()
                  + "\" state \""
                  + name
                  + "\": transition target \""
                  + target
                  + "\" is not defined");
        }
      }
      if (opts.timeoutTarget() != null && !states.containsKey(opts.timeoutTarget())) {
        probs.add(
            "workflow \""
                + kind.name()
                + "\" state \""
                + name
                + "\": timeout target \""
                + opts.timeoutTarget()
                + "\" is not defined");
      }
      if (opts.errorTarget() != null && !states.containsKey(opts.errorTarget())) {
        probs.add(
            "workflow \""
                + kind.name()
                + "\" state \""
                + name
                + "\": error target \""
                + opts.errorTarget()
                + "\" is not defined");
      }
    }

    if (states.containsKey(kind.initialState())) {
      Set<StateName> visited = new HashSet<>();
      Deque<StateName> queue = new ArrayDeque<>();
      visited.add(kind.initialState());
      queue.add(kind.initialState());
      while (!queue.isEmpty()) {
        StateName cur = queue.removeFirst();
        StateDef<D> sd = states.get(cur);
        if (sd == null) {
          continue;
        }
        List<StateName> edges = new ArrayList<>(sd.options().transitionsTo());
        if (sd.options().timeoutTarget() != null) {
          edges.add(sd.options().timeoutTarget());
        }
        if (sd.options().errorTarget() != null) {
          edges.add(sd.options().errorTarget());
        }
        for (StateName next : edges) {
          if (states.containsKey(next) && visited.add(next)) {
            queue.addLast(next);
          }
        }
      }
      for (StateName name : stateOrder) {
        if (!visited.contains(name)) {
          probs.add(
              "workflow \""
                  + kind.name()
                  + "\" state \""
                  + name
                  + "\": unreachable from initial state \""
                  + kind.initialState()
                  + "\"");
        }
      }
    }
    return probs;
  }

  /**
   * Generates the deterministic Mermaid {@code stateDiagram-v2} matching {@code
   * conformance/workflows/mermaid.json} byte for byte.
   */
  public String mermaid() {
    StringBuilder sb = new StringBuilder();
    sb.append("stateDiagram-v2\n");
    sb.append("    [*] --> ").append(mermaidId(kind.initialState().value())).append('\n');
    for (StateName name : stateOrder) {
      StateDef<D> sd = states.get(name);
      if (sd == null) {
        continue;
      }
      String label = sd.options().label();
      sb.append("    state \"")
          .append((label.isEmpty() ? name.value() : label).replace('"', '\''))
          .append("\" as ")
          .append(mermaidId(name.value()))
          .append('\n');
    }
    for (StateName name : stateOrder) {
      StateDef<D> sd = states.get(name);
      if (sd == null) {
        continue;
      }
      StateOptions opts = sd.options();
      if (opts.terminal() && opts.transitionsTo().isEmpty()) {
        sb.append("    ").append(mermaidId(name.value())).append(" --> [*]\n");
      } else {
        for (StateName target : opts.transitionsTo()) {
          sb.append("    ").append(mermaidId(name.value())).append(" --> ").append(mermaidId(target.value())).append('\n');
        }
        if (opts.terminal()) {
          sb.append("    ").append(mermaidId(name.value())).append(" --> [*]\n");
        }
      }
      if (opts.timeoutTarget() != null) {
        sb.append("    ")
            .append(mermaidId(name.value()))
            .append(" --> ")
            .append(mermaidId(opts.timeoutTarget().value()))
            .append(" : timeout\n");
      }
      if (opts.errorTarget() != null) {
        sb.append("    ")
            .append(mermaidId(name.value()))
            .append(" --> ")
            .append(mermaidId(opts.errorTarget().value()))
            .append(" : on error\n");
      }
    }
    return sb.toString();
  }

  /** Annotates {@link #mermaid()} with visited, current, and failed classes for a specific run. */
  public String mermaidForRun(
      WorkflowViews.RunView run, List<WorkflowViews.TransitionView> transitions) {
    StringBuilder sb = new StringBuilder(mermaid());
    Set<String> visited = new HashSet<>();
    for (WorkflowViews.TransitionView tr : transitions) {
      if (!tr.stateName().isEmpty() && !tr.stateName().equals(run.currentState())) {
        visited.add(tr.stateName());
      }
    }
    if (!visited.isEmpty() || !run.currentState().isEmpty()) {
      sb.append("    classDef visited fill:#e6f4ea,stroke:#1e8e3e,color:#137333\n");
      sb.append("    classDef current fill:#e8f0fe,stroke:#1a73e8,stroke-width:2px,color:#174ea6\n");
      sb.append("    classDef failed fill:#fce8e6,stroke:#d93025,stroke-width:2px,color:#a50e0e\n");
      for (StateName sn : stateOrder) {
        if (visited.contains(sn.value())) {
          sb.append("    class ").append(mermaidId(sn.value())).append(" visited\n");
        }
      }
      if (!run.currentState().isEmpty()) {
        String cls =
            switch (run.state()) {
              case FAILED -> "failed";
              case COMPLETED -> "visited";
              default -> "current";
            };
        sb.append("    class ").append(mermaidId(run.currentState())).append(' ').append(cls).append('\n');
      }
    }
    return sb.toString();
  }

  /**
   * What a state is called inside a diagram; its label is what a reader sees. A name does not do: Mermaid
   * reads a hyphen as the start of an arrow, and note, class or default as words of its own.
   */
  private static String mermaidId(String name) {
    return "s_" + name.replace('-', '_');
  }
}
