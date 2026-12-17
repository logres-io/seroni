package io.logres.seroni.core;

import io.logres.seroni.config.Config;
import io.logres.seroni.config.EnvironmentVariables;
import io.logres.seroni.metrics.Metrics;
import io.logres.seroni.trace.Tracer;
import java.io.PrintStream;
import java.time.Duration;
import java.time.InstantSource;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import org.jspecify.annotations.Nullable;

/**
 * Passed to the application's linear build function: carries the validated configuration, core
 * runtime primitives (clocks, ids, metrics, tracer, health, background loops, unavailability) and
 * lifecycle registration hooks ({@link #onStarted}, {@link #onServe}, {@link #onStopServing},
 * {@link #onClose}, {@link #onShutdown}, {@link #command}).
 *
 * <p>Nothing registered with {@link #onStarted}, {@link #onServe}, or {@link #background()} runs
 * until the build function returns.
 */
public final class Boot {

  /** A lifecycle callback invoked during start-up or shutdown. */
  @FunctionalInterface
  public interface LifecycleAction {
    void run() throws Exception;
  }

  /** A one-shot CLI command registered during build (runs without starting loops or serving). */
  public interface BootCommand {
    /** Command name matching {@code [a-z][a-z0-9-]*}. */
    String name();

    /** Short description shown by {@code list}. */
    default String description() {
      return "";
    }

    /** Executes the command and returns the process exit code. */
    int run(List<String> args, PrintStream out) throws Exception;
  }

  record NamedAction(String name, LifecycleAction action) {}

  private final String appName;
  private final Config config;
  private final EnvironmentVariables environment;
  private final InstantSource clock;
  private final MonotonicClock monotonicClock;
  private final Ids ids;
  private final Metrics metrics;
  private final Tracer tracer;
  private final Health health;
  private final Background background;
  private final Unavailability unavailability;
  private final Duration shutdownDrain;
  private final Declarations declarations;

  private final List<Problem> problems = new ArrayList<>();
  private final List<NamedAction> startedActions = new ArrayList<>();
  private final List<NamedAction> serveActions = new ArrayList<>();
  private final List<NamedAction> stopServingActions = new ArrayList<>();
  private final List<NamedAction> shutdownActions = new ArrayList<>();
  private final Map<String, BootCommand> commands = new LinkedHashMap<>();

  Boot(
      String appName,
      Config config,
      EnvironmentVariables environment,
      InstantSource clock,
      MonotonicClock monotonicClock,
      Ids ids,
      Metrics metrics,
      Tracer tracer,
      Health health,
      Background background,
      Unavailability unavailability,
      Duration shutdownDrain,
      Declarations declarations) {
    this.appName = appName;
    this.config = config;
    this.environment = environment;
    this.clock = clock;
    this.monotonicClock = monotonicClock;
    this.ids = ids;
    this.metrics = metrics;
    this.tracer = tracer;
    this.health = health;
    this.background = background;
    this.unavailability = unavailability;
    this.shutdownDrain = shutdownDrain;
    this.declarations = declarations;
  }

  public String appName() {
    return appName;
  }

  public Config config() {
    return config;
  }

  public EnvironmentVariables environment() {
    return environment;
  }

  public InstantSource clock() {
    return clock;
  }

  public MonotonicClock monotonicClock() {
    return monotonicClock;
  }

  public Ids ids() {
    return ids;
  }

  public Metrics metrics() {
    return metrics;
  }

  public Tracer tracer() {
    return tracer;
  }

  public Health health() {
    return health;
  }

  public Background background() {
    return background;
  }

  public Unavailability unavailability() {
    return unavailability;
  }

  public Duration shutdownDrain() {
    return shutdownDrain;
  }

  public Declarations declarations() {
    return declarations;
  }

  /** Returns all declaration-phase contributions of the given type, in declaration order. */
  public <T> List<T> contributions(Class<T> type) {
    return declarations.contributions(type);
  }

  /** Records a start-up problem; build failures are reported together in a {@link StartupException}. */
  public void problem(String module, @Nullable String key, String message) {
    problems.add(Problem.of(module, key, message));
  }

  /** Registers an action run after build returns, before background loops and serving start. */
  public void onStarted(String name, LifecycleAction action) {
    startedActions.add(new NamedAction(Objects.requireNonNull(name, "name"), Objects.requireNonNull(action, "action")));
  }

  /** Registers a serving action (such as starting the HTTP listener) run after loops start. */
  public void onServe(String name, LifecycleAction action) {
    serveActions.add(new NamedAction(Objects.requireNonNull(name, "name"), Objects.requireNonNull(action, "action")));
  }

  /**
   * Registers an action run first during shutdown (right after background loops stop and before any
   * pools or resources close), in reverse registration order.
   */
  public void onStopServing(String name, LifecycleAction action) {
    stopServingActions.add(
        new NamedAction(Objects.requireNonNull(name, "name"), Objects.requireNonNull(action, "action")));
  }

  /** Registers an action run during shutdown in reverse registration order, bounded by drain. */
  public void onShutdown(String name, LifecycleAction action) {
    shutdownActions.add(
        new NamedAction(Objects.requireNonNull(name, "name"), Objects.requireNonNull(action, "action")));
  }

  /** Registers a resource to be closed during shutdown in reverse registration order. */
  public <T extends AutoCloseable> T onClose(String name, T resource) {
    Objects.requireNonNull(resource, "resource");
    onShutdown(name, resource::close);
    return resource;
  }

  /** Registers a build-phase CLI command (such as {@code sync}). */
  public void command(BootCommand command) {
    Objects.requireNonNull(command, "command");
    String name = command.name();
    if (commands.containsKey(name)) {
      problems.add(Problem.of("boot", "command " + name, "command claimed twice"));
      return;
    }
    commands.put(name, command);
  }

  List<Problem> problems() {
    return List.copyOf(problems);
  }

  List<NamedAction> startedActions() {
    return List.copyOf(startedActions);
  }

  List<NamedAction> serveActions() {
    return List.copyOf(serveActions);
  }

  List<NamedAction> stopServingActions() {
    return List.copyOf(stopServingActions);
  }

  List<NamedAction> shutdownActions() {
    return List.copyOf(shutdownActions);
  }

  Map<String, BootCommand> commands() {
    return commands;
  }
}
