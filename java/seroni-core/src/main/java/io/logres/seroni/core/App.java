package io.logres.seroni.core;

import io.logres.seroni.config.ComponentClaim;
import io.logres.seroni.config.Config;
import io.logres.seroni.config.Declaration;
import io.logres.seroni.config.EnvExample;
import io.logres.seroni.config.EnvironmentVariables;
import io.logres.seroni.config.KeyRules;
import io.logres.seroni.config.Setting;
import io.logres.seroni.metrics.Metrics;
import java.io.PrintStream;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * An application being declared for linear assembly (matching Go's {@code fw.App} and Rust's
 * {@code fw_core::App}). Capabilities declare their settings, component claims, migrations and
 * declaration-phase commands through {@link #module(String)}, then {@link #start(BuildFunction)} or
 * {@link #launch(String[], BuildFunction)} validates all configuration at once and invokes the
 * linear build function with a {@link Boot}.
 */
public final class App {

  /** Linear build function returning a typed services record/handle for tests or callers. */
  @FunctionalInterface
  public interface BuildFunction<T extends @Nullable Object> {
    T build(Boot boot) throws Exception;
  }

  /** Linear build action for applications that do not need a typed services return value. */
  @FunctionalInterface
  public interface BuildAction {
    void build(Boot boot) throws Exception;
  }

  /** Result of {@link #launch}: either a CLI command ran, or the application is running. */
  public sealed interface LaunchResult<T extends @Nullable Object> {
    record Started<T extends @Nullable Object>(Running<T> running) implements LaunchResult<T> {}

    record Ran<T extends @Nullable Object>(int exitCode) implements LaunchResult<T> {}
  }

  /** The core module id. */
  public static final String CORE_ID = "core";

  /** {@code app.shutdown.drain}: time each shutdown step may take before it is logged as overrun. */
  public static final Setting<Duration> SHUTDOWN_DRAIN =
      Setting.duration("app.shutdown.drain")
          .withDefault(Duration.ofSeconds(10))
          .describedAs("Time each shutdown step may take before it is logged as overrun.");

  /** {@code app.health.timeout}: time each health check may take before it reports TimedOut. */
  public static final Setting<Duration> HEALTH_TIMEOUT =
      Setting.duration("app.health.timeout")
          .withDefault(Duration.ofSeconds(2))
          .describedAs("Time each health check may take before it reports TimedOut.");

  /** {@code app.health.critical}: health checks that decide readiness. */
  public static final Setting<List<String>> HEALTH_CRITICAL =
      Setting.stringList("app.health.critical")
          .withDefault(List.of())
          .describedAs(
              "Names of health checks that decide readiness, whatever their module asked for.");

  /** {@code app.health.informational}: health checks reported without affecting readiness. */
  public static final Setting<List<String>> HEALTH_INFORMATIONAL =
      Setting.stringList("app.health.informational")
          .withDefault(List.of())
          .describedAs(
              "Names of health checks that are reported but never make the application not ready.");

  /** {@code app.metrics.driver}: metrics driver ({@code memory} or {@code noop}). */
  public static final Setting<Metrics.Driver> METRICS_DRIVER =
      Setting.enumOf("app.metrics.driver", List.of(Metrics.Driver.values()))
          .withDefault(Metrics.Driver.MEMORY)
          .describedAs("Metrics driver: memory (readable, Prometheus endpoint) or noop.");

  /** {@code app.metrics.max-series}: most series one metric may hold. */
  public static final Setting<Integer> METRICS_MAX_SERIES =
      Setting.integer("app.metrics.max-series")
          .withDefault(1000)
          .describedAs(
              "Most series one metric may hold (1 to 100000); further label combinations are dropped.");

  private static final Logger LOG = LoggerFactory.getLogger(App.class);
  private static final Pattern SLUG = Pattern.compile("[a-z][a-z0-9-]*");

  private final String name;
  private final AppOptions options;

  private boolean sealed;
  private final List<String> moduleIds = new ArrayList<>();
  private final Set<String> moduleIdSet = new HashSet<>();
  private final List<Problem> problems = new ArrayList<>();
  private final List<Declaration> declarations = new ArrayList<>();
  private final List<ComponentClaim> claims = new ArrayList<>();
  private final List<ComponentClaim> legacyClaims = new ArrayList<>();
  private final Map<Class<?>, List<Object>> contributions = new LinkedHashMap<>();
  private final Map<String, DeclarationCommand> declarationCommands = new LinkedHashMap<>();
  private final Map<String, Declarations.CommandInfo> declaredBootCommands = new LinkedHashMap<>();
  private final Map<String, String> commandModules = new LinkedHashMap<>();

  private App(String name, AppOptions options) {
    this.name = Objects.requireNonNull(name, "name");
    this.options = Objects.requireNonNull(options, "options");
    if (!SLUG.matcher(name).matches()) {
      problems.add(Problem.of(CORE_ID, null, "application name must match [a-z][a-z0-9-]*: " + name));
    }
    declareCore();
  }

  /** Creates an application with production defaults. */
  public static App create(String name) {
    return new App(name, AppOptions.defaults());
  }

  /** Creates an application with explicit options. */
  public static App create(String name, AppOptions options) {
    return new App(name, options);
  }

  /** The application's name. */
  public String name() {
    return name;
  }

  /**
   * Claims a module id and returns its {@link Declarer}. Ids match {@code [a-z][a-z0-9-]*} and must
   * be unique in the application.
   */
  public Declarer module(String id) {
    requireNotSealed("module");
    Objects.requireNonNull(id, "id");
    if (!SLUG.matcher(id).matches()) {
      problems.add(Problem.of(id, null, "module id must match [a-z][a-z0-9-]*"));
    } else if (!moduleIdSet.add(id)) {
      problems.add(Problem.of(id, null, "duplicate module id"));
    } else {
      moduleIds.add(id);
    }
    return new Declarer(this, id);
  }

  /** Seals declarations and returns a read-only snapshot (no config loaded, nothing built). */
  public Declarations declarations() {
    sealed = true;
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }
    return snapshot(Map.of());
  }

  /** Configures, builds, starts, and serves the application, returning its {@link Running} handle. */
  public <T extends @Nullable Object> Running<T> start(BuildFunction<T> build) {
    Objects.requireNonNull(build, "build");
    sealed = true;
    Boot boot = configureAndCreateBoot();
    T services = invokeBuild(boot, build);
    Running<T> running = startAndServe(boot, services);
    if (options.shutdownHook()) {
      running.installShutdownHook();
    }
    return running;
  }

  /** Configures, builds, starts, and serves the application when no services handle is needed. */
  public Running<@Nullable Void> startAction(BuildAction build) {
    Objects.requireNonNull(build, "build");
    return this.<@Nullable Void>start(
        b -> {
          build.build(b);
          return null;
        });
  }

  /**
   * Dispatches a declaration-phase command ({@code list}, {@code config-schema}, {@code openapi},
   * {@code routes}), a build-phase command ({@code sync}), or starts the application.
   */
  public <T extends @Nullable Object> LaunchResult<T> launch(String[] args, BuildFunction<T> build) {
    Objects.requireNonNull(args, "args");
    Objects.requireNonNull(build, "build");
    sealed = true;
    @Nullable DeclarationCommand declared = args.length == 0 ? null : declarationCommands.get(args[0]);
    if (declared != null) {
      if (!problems.isEmpty()) {
        throw new StartupException(problems);
      }
      PrintStream out = options.output();
      try {
        int code = declared.run(snapshot(Map.of()), List.of(args).subList(1, args.length), out);
        out.flush();
        return new LaunchResult.Ran<>(code);
      } catch (Throwable e) {
        LOG.error("command '{}' failed: {}", declared.name(), describe(e), e);
        return new LaunchResult.Ran<>(1);
      }
    }
    Boot boot = configureAndCreateBoot();
    T services = invokeBuild(boot, build);
    Boot.@Nullable BootCommand bootCmd = args.length == 0 ? null : boot.commands().get(args[0]);
    if (bootCmd == null) {
      if (args.length > 0 && !args[0].equals("serve")) {
        List<String> known = new ArrayList<>();
        known.add("serve");
        for (String c : declarationCommands.keySet()) {
          if (!known.contains(c)) {
            known.add(c);
          }
        }
        for (String c : boot.commands().keySet()) {
          if (!known.contains(c)) {
            known.add(c);
          }
        }
        known.sort(String::compareTo);
        new Running<>(name, services, boot).close();
        System.err.printf("Unknown command '%s' (available: %s)%n", args[0], String.join(", ", known));
        return new LaunchResult.Ran<>(2);
      }
      Running<T> running = startAndServe(boot, services);
      if (options.shutdownHook()) {
        running.installShutdownHook();
      }
      return new LaunchResult.Started<>(running);
    }
    PrintStream out = options.output();
    try {
      int code = bootCmd.run(List.of(args).subList(1, args.length), out);
      out.flush();
      return new LaunchResult.Ran<>(code);
    } catch (Throwable e) {
      LOG.error("command '{}' failed: {}", bootCmd.name(), describe(e), e);
      return new LaunchResult.Ran<>(1);
    } finally {
      new Running<>(name, services, boot).close();
    }
  }

  /** Convenience overload of {@link #launch(String[], BuildFunction)} when no services handle is needed. */
  public LaunchResult<@Nullable Void> launchAction(String[] args, BuildAction build) {
    Objects.requireNonNull(build, "build");
    return this.<@Nullable Void>launch(
        args,
        b -> {
          build.build(b);
          return null;
        });
  }

  // ---- package-private declaration helpers -------------------------------------------------

  void declareSetting(String moduleId, Setting<?> setting) {
    requireNotSealed("declare");
    declarations.add(new Declaration(moduleId, setting));
  }

  void claimComponent(String moduleId, String component) {
    requireNotSealed("claimComponent");
    if (!SLUG.matcher(component).matches()) {
      problems.add(Problem.of(moduleId, component, "component name must match [a-z][a-z0-9-]*"));
      return;
    }
    for (ComponentClaim existing : claims) {
      if (existing.component().equals(component)) {
        problems.add(
            Problem.of(
                moduleId,
                component,
                "component already claimed by module '" + existing.module() + "'"));
        return;
      }
    }
    claims.add(new ComponentClaim(moduleId, component));
  }

  void claimLegacyComponent(String moduleId, String component) {
    requireNotSealed("claimLegacyComponent");
    if (!SLUG.matcher(component).matches()) {
      problems.add(Problem.of(moduleId, component, "legacy component name must match [a-z][a-z0-9-]*"));
      return;
    }
    legacyClaims.add(new ComponentClaim(moduleId, component)); // duplicates are found when configuration loads
  }

  void contribute(Class<?> type, Object item) {
    requireNotSealed("contribute");
    contributions.computeIfAbsent(type, k -> new ArrayList<>()).add(item);
  }

  void registerDeclarationCommand(String moduleId, DeclarationCommand command) {
    requireNotSealed("declarationCommand");
    String cmdName = command.name();
    if (!SLUG.matcher(cmdName).matches()) {
      problems.add(Problem.of(moduleId, cmdName, "command name must match [a-z][a-z0-9-]*"));
      return;
    }
    String existing = commandModules.putIfAbsent(cmdName, moduleId);
    if (existing != null) {
      problems.add(Problem.of(moduleId, cmdName, "command already claimed by module '" + existing + "'"));
      return;
    }
    declarationCommands.put(cmdName, command);
  }

  void registerDeclaredCommand(String moduleId, String cmdName, String description) {
    requireNotSealed("command");
    if (!SLUG.matcher(cmdName).matches()) {
      problems.add(Problem.of(moduleId, cmdName, "command name must match [a-z][a-z0-9-]*"));
      return;
    }
    String existing = commandModules.putIfAbsent(cmdName, moduleId);
    if (existing != null) {
      problems.add(Problem.of(moduleId, cmdName, "command already claimed by module '" + existing + "'"));
      return;
    }
    declaredBootCommands.put(cmdName, new Declarations.CommandInfo(cmdName, moduleId, "boot", description));
  }

  void recordProblem(Problem problem) {
    problems.add(problem);
  }

  private void requireNotSealed(String what) {
    if (sealed) {
      throw new IllegalStateException(
          "App." + what + " called after start/launch/declarations began; declare everything before");
    }
  }

  // ---- core declarations & boot construction -----------------------------------------------

  private void declareCore() {
    Declarer core = module(CORE_ID);
    core.claimComponent("app");
    core.declare(SHUTDOWN_DRAIN);
    core.declare(HEALTH_TIMEOUT);
    core.declare(HEALTH_CRITICAL);
    core.declare(HEALTH_INFORMATIONAL);
    core.declare(METRICS_DRIVER);
    core.declare(METRICS_MAX_SERIES);
    TracingSettings.declare(core);
    core.declarationCommand(listCommand());
    core.declarationCommand(configSchemaCommand());
  }

  private Boot configureAndCreateBoot() {
    Config config = null;
    switch (Config.load(
            options.configDirectory(),
            options.environment(),
            options.applicationDefaults(),
            declarations,
            KeyRules.framework(claims, legacyClaims))) {
      case Config.Ok ok -> config = ok.config();
      case Config.Failed failed ->
          failed.problems().forEach(p -> problems.add(Problem.fromConfig(p, null)));
    }
    if (config == null || !problems.isEmpty()) {
      throw new StartupException(problems);
    }

    Duration drain = config.get(SHUTDOWN_DRAIN);
    Set<String> forcedCritical = new HashSet<>(config.get(HEALTH_CRITICAL));
    Set<String> forcedInformational = new HashSet<>(config.get(HEALTH_INFORMATIONAL));
    for (String checkName : forcedCritical) {
      if (forcedInformational.contains(checkName)) {
        problems.add(
            Problem.of(
                CORE_ID,
                HEALTH_INFORMATIONAL.key(),
                "health check '" + checkName + "' is also listed in " + HEALTH_CRITICAL.key()));
      }
    }
    int maxSeries = config.get(METRICS_MAX_SERIES);
    if (maxSeries < 1 || maxSeries > 100_000) {
      problems.add(Problem.of(CORE_ID, METRICS_MAX_SERIES.key(), "must be 1 to 100000"));
    }
    if (!problems.isEmpty()) {
      throw new StartupException(problems);
    }

    for (String warning : config.warnings()) {
      LOG.warn("configuration: {}", warning);
    }
    for (Config.LegacyKeyUse use : config.legacyKeyUses()) {
      LOG.warn(
          "configuration key '{}' is a legacy spelling of '{}' (declared by module '{}', read from {});"
              + " rename it, the legacy spelling is removed in a major version",
          use.legacyKey(),
          use.key(),
          use.module(),
          use.source());
    }

    Health health =
        new Health(
            config.get(HEALTH_TIMEOUT),
            options.monotonicClock(),
            forcedCritical,
            forcedInformational);
    Metrics metrics =
        switch (config.get(METRICS_DRIVER)) {
          case MEMORY -> Metrics.memory(maxSeries, options.monotonicClock());
          case NOOP -> Metrics.noop();
        };
    Ids ids = new Ids(options.instantSource());
    TraceExport traceExport =
        TraceExport.build(
            config,
            metrics,
            options.instantSource(),
            options.monotonicClock(),
            health,
            ids,
            name,
            options.version(),
            options.traceExporter());
    Background background =
        new Background(health, metrics, options.monotonicClock(), traceExport.tracer());
    Boot boot =
        new Boot(
            name,
            config,
            EnvironmentVariables.of(options.environment()),
            options.instantSource(),
            options.monotonicClock(),
            ids,
            metrics,
            traceExport.tracer(),
            health,
            background,
            new Unavailability(),
            drain,
            snapshot(Map.of()));
    boot.onStarted("trace-export", traceExport::start);
    boot.onClose("trace-export", traceExport);
    return boot;
  }

  private <T extends @Nullable Object> T invokeBuild(Boot boot, BuildFunction<T> build) {
    T services;
    try {
      services = build.build(boot);
    } catch (StartupException e) {
      new Running<@Nullable Void>(name, null, boot).close();
      throw e;
    } catch (Error e) {
      new Running<@Nullable Void>(name, null, boot).close();
      throw e;
    } catch (Exception e) {
      new Running<@Nullable Void>(name, null, boot).close();
      throw new StartupException(List.of(new Problem("build", null, null, describe(e), e)));
    }
    // Outside the try: the catch blocks close too, and the shutdown actions run once.
    if (!boot.problems().isEmpty()) {
      new Running<>(name, services, boot).close();
      throw new StartupException(boot.problems());
    }
    return services;
  }

  private <T extends @Nullable Object> Running<T> startAndServe(Boot boot, T services) {
    Running<T> running = new Running<>(name, services, boot);
    try {
      for (Boot.NamedAction step : boot.startedActions()) {
        try {
          step.action().run();
        } catch (StartupException e) {
          running.close();
          throw e;
        } catch (Exception e) {
          running.close();
          throw new StartupException(
              List.of(new Problem(step.name(), null, null, "started failed: " + describe(e), e)));
        }
      }
      boot.background().startAll();
      for (Boot.NamedAction step : boot.serveActions()) {
        try {
          step.action().run();
        } catch (StartupException e) {
          running.close();
          throw e;
        } catch (Exception e) {
          running.close();
          throw new StartupException(
              List.of(new Problem(step.name(), null, null, "serve failed: " + describe(e), e)));
        }
      }
      return running;
    } catch (Error e) {
      running.close();
      throw e;
    }
  }

  private Declarations snapshot(Map<String, Boot.BootCommand> bootCommands) {
    List<Declarations.CommandInfo> cmdInfos = new ArrayList<>();
    for (Map.Entry<String, DeclarationCommand> entry : declarationCommands.entrySet()) {
      String mod = commandModules.getOrDefault(entry.getKey(), "");
      cmdInfos.add(
          new Declarations.CommandInfo(
              entry.getKey(), mod, "declaration", entry.getValue().description()));
    }
    for (Map.Entry<String, Declarations.CommandInfo> entry : declaredBootCommands.entrySet()) {
      cmdInfos.add(entry.getValue());
    }
    for (Map.Entry<String, Boot.BootCommand> entry : bootCommands.entrySet()) {
      if (!declaredBootCommands.containsKey(entry.getKey())) {
        cmdInfos.add(
            new Declarations.CommandInfo(entry.getKey(), "boot", "boot", entry.getValue().description()));
      }
    }
    return new Declarations(moduleIds, declarations, contributions, cmdInfos);
  }

  private static String describe(Throwable e) {
    return e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
  }

  private static DeclarationCommand listCommand() {
    return new DeclarationCommand() {
      @Override
      public String name() {
        return "list";
      }

      @Override
      public String description() {
        return "List every declared command of this application.";
      }

      @Override
      public int run(Declarations declarations, List<String> args, PrintStream out) {
        List<Declarations.CommandInfo> cmds = new ArrayList<>();
        cmds.add(new Declarations.CommandInfo("serve", CORE_ID, "default", "Start the application."));
        cmds.addAll(declarations.commands());
        cmds.sort(Comparator.comparing(Declarations.CommandInfo::name));
        out.printf("%-20s %-13s %-16s %s%n", "COMMAND", "PHASE", "MODULE", "DESCRIPTION");
        for (Declarations.CommandInfo c : cmds) {
          out.printf("%-20s %-13s %-16s %s%n", c.name(), c.phase(), c.module(), c.description());
        }
        return 0;
      }
    };
  }

  private static void printRow(
      PrintStream out, String format, boolean withLegacy, String... columns) {
    if (withLegacy) {
      out.printf(format, (Object[]) columns);
    } else {
      out.printf(format, (Object[]) Arrays.copyOf(columns, columns.length - 1));
    }
  }

  private static DeclarationCommand configSchemaCommand() {
    return new DeclarationCommand() {
      @Override
      public String name() {
        return "config-schema";
      }

      @Override
      public String description() {
        return "Print every declared configuration setting, its type, default, and environment variable;"
            + " --env writes them as a commented .env.example.";
      }

      @Override
      public int run(Declarations declarations, List<String> args, PrintStream out) {
        if (args.contains("--env")) {
          out.print(EnvExample.write(declarations.settings()));
          return 0;
        }
        List<Declaration> sorted = new ArrayList<>(declarations.settings());
        sorted.sort(Comparator.comparing(d -> d.setting().key()));
        boolean anyLegacy = sorted.stream().anyMatch(d -> !d.setting().legacyKeys().isEmpty());
        String format =
            anyLegacy
                ? "%-34s %-34s %-16s %-14s %-15s %-16s %s%n"
                : "%-34s %-34s %-16s %-14s %-15s %s%n";
        printRow(out, format, anyLegacy, "KEY", "ENV", "TYPE", "DEFAULT", "FLAGS", "MODULE", "ALSO READ AS");
        for (Declaration d : sorted) {
          Setting<?> s = d.setting();
          String env = s.key().toUpperCase(Locale.ROOT).replace('.', '_').replace('-', '_');
          String def = !s.type().isSecret() && s.defaultValue() != null ? String.valueOf(s.defaultValue()) : "-";
          List<String> flags = new ArrayList<>();
          if (s.required()) {
            flags.add("required");
          }
          if (s.type().isSecret()) {
            flags.add("secret");
          }
          String flagText = flags.isEmpty() ? "-" : String.join(",", flags);
          List<String> also = new ArrayList<>();
          for (String legacyKey : s.legacyKeys()) {
            also.add(legacyKey + " (" + legacyKey.toUpperCase(Locale.ROOT).replace('.', '_').replace('-', '_') + ")");
          }
          printRow(
              out,
              format,
              anyLegacy,
              s.key(),
              env,
              s.type().describe(),
              def,
              flagText,
              d.module(),
              also.isEmpty() ? "-" : String.join(", ", also));
        }
        return 0;
      }
    };
  }
}
