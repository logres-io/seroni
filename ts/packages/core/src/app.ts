import { Background } from "./background.ts";
import { systemClock, type Clock } from "./clock.ts";
import { configSchemaText, listText } from "./commands.ts";
import {
  between,
  FRAMEWORK_REMOVED_KEYS,
  loadConfig,
  Setting,
  type ComponentClaim,
  type ConfigSnapshot,
  type DeclaredSetting,
  type Presence,
  type SettingHandle,
  type SettingSpec,
} from "./config.ts";
import { HealthRegistry, type Health } from "./health.ts";
import { jsonLogger, textLogger, type Logger } from "./logger.ts";
import { MemoryMetrics, NoopMetrics, type Metrics } from "./metrics.ts";
import {
  nodeCrypto,
  nodeFileSystem,
  processEnvironment,
  processSignals,
  type CryptoPort,
  type EnvironmentPort,
  type FileSystemPort,
  type SignalsPort,
} from "./ports.ts";
import {
  err,
  formatStartupError,
  ok,
  startupError,
  type Result,
  type StartupError,
  type StartupProblem,
} from "./result.ts";
import { createSpanControl, type SpanControl } from "./spans.ts";
import { Ids } from "./tsid.ts";

export interface MigrationSetRef {
  readonly module: string;
  readonly migrations: readonly {
    readonly version: number;
    readonly description: string;
    readonly sql: string;
  }[];
}

export interface Declarations {
  readonly moduleId: string;
  setting<T, P extends Presence>(spec: SettingSpec<T, P>): SettingHandle<T, P>;
  migrations(
    migrations: readonly {
      readonly version: number;
      readonly description: string;
      readonly sql: string;
    }[],
  ): void;
  /**
   * Claims a command that `launch` runs right after declaration when it is the first argument, before
   * configuration is read: no configuration file, environment, database or network is needed.
   * `run` writes to `out` and returns the exit code. A name claimed twice, or `serve`, is a start-up problem.
   */
  declarationCommand(name: string, run: DeclarationCommandRun): void;
  /** Claims a component: any key under it that no module declares fails start-up as unknown. */
  claimComponent(component: string): void;
  /**
   * Claims a legacy component: under it the legacy keys of declared settings are the known keys, and any
   * other key fails start-up as unknown (config-and-code contract section 8a item 9). A legacy key
   * under a component nobody claims is still read.
   */
  claimLegacyComponent(component: string): void;
}

/** What a declaration-phase command writes to: the process's standard output unless a test gives its own. */
export interface CommandOutput {
  write(text: string): void;
}

export type DeclarationCommandRun = (args: readonly string[], out: CommandOutput) => Promise<number>;

export interface Module<Handles> {
  readonly id: string;
  declare(d: Declarations): Handles;
}

export interface Command {
  readonly name: string;
  readonly description: string;
  run(args: readonly string[]): Promise<number>;
}

export interface RunningServer {
  readonly close: (drainMs?: number) => Promise<void>;
}

export interface Serve {
  start(): Promise<Result<RunningServer, StartupError>>;
}

export interface Boot {
  readonly appName: string;
  readonly appEnv: string;
  readonly config: ConfigSnapshot;
  readonly health: Health;
  readonly background: Background;
  /** Read live by the packages that make spans; `buildTracing` sets it. */
  readonly spans?: SpanControl;
  readonly metrics: Metrics;
  readonly ids: Ids;
  readonly clock: Clock;
  readonly crypto: CryptoPort;
  readonly fs: FileSystemPort;
  readonly env: EnvironmentPort;
  readonly logger: Logger;
  readonly migrationSets: readonly MigrationSetRef[];
  read<T>(handle: SettingHandle<T, "present">): T;
  read<T>(handle: SettingHandle<T, "optional">): T | undefined;
  onStarted(name: string, fn: () => Promise<Result<void, StartupError>>): void;
  onShutdown(name: string, fn: () => Promise<void>): void;
  command(cmd: Command): void;
}

export interface AppDeclareOptions {
  readonly name: string;
  /** Where `.env` and `.env.local` are read (env-files contract section 2): the working directory when absent. */
  readonly configDir?: string;
  /**
   * The application's defaults for declared settings, its own or the framework's (env-files contract section 6): text,
   * parsed and range-checked like a value from a file, by dotted key. They are above a declaration's default and below
   * `.env`, `.env.local` and the environment, so a deployment can still change every value. A key that no module
   * declares, and a secret, fail the start.
   *
   * ```ts
   * App.declare({ name: "orders", defaults: { "logres.application": "orders", "app.shutdown.drain": "20s" } })
   * ```
   */
  readonly defaults?: Readonly<Record<string, string>>;
  readonly fs?: FileSystemPort;
  readonly env?: EnvironmentPort;
  readonly clock?: Clock;
  readonly crypto?: CryptoPort;
  readonly signals?: SignalsPort;
  /** Used as it is: `app.log.level` and `app.log.format` then do not apply. */
  readonly logger?: Logger;
}

export interface Configured {
  readonly appName: string;
  readonly config: ConfigSnapshot;
  readonly boot: Boot;
  readonly startHooks: readonly { readonly name: string; readonly fn: () => Promise<Result<void, StartupError>> }[];
  readonly shutdownHooks: readonly { readonly name: string; readonly fn: () => Promise<void> }[];
  readonly commands: ReadonlyMap<string, Command>;
  readonly drainMs: number;
  readonly signals: SignalsPort;
}

export interface Declaring {
  module<H>(mod: Module<H>): H;
  /** The declaration-phase command named `name`, if a module claimed it. */
  declarationCommand(name: string): DeclarationCommandRun | undefined;
  /** The names of the declaration-phase commands, in the order they were claimed. */
  declarationCommandNames(): readonly string[];
  /** Mistakes found while declaring (a command claimed twice); `configure` and `launch` report them. */
  readonly problems: readonly StartupProblem[];
  configure(): Promise<Result<Configured, StartupError>>;
}

const CORE = "core";
const SECOND = 1_000_000_000n;

const coreSettings = {
  drain: Setting.duration(
    "app.shutdown.drain",
    "Time each shutdown step may take before it is logged as overrun.",
  ).default(10n * SECOND),
  healthTimeout: Setting.duration(
    "app.health.timeout",
    "Time each health check may take before it reports TimedOut.",
  ).default(2n * SECOND),
  critical: Setting.stringList(
    "app.health.critical",
    "Names of health checks that decide readiness, whatever their module asked for.",
  ).default([]),
  informational: Setting.stringList(
    "app.health.informational",
    "Names of health checks that are reported but never make the application not ready.",
  ).default([]),
  metricsDriver: Setting.enum(
    "app.metrics.driver",
    ["MEMORY", "NOOP"],
    "Metrics driver: memory (readable, Prometheus endpoint) or noop.",
  ).default("MEMORY"),
  maxSeries: Setting.integer(
    "app.metrics.max-series",
    "Most series one metric may hold (1 to 100000); further label combinations are dropped.",
  )
    .checked(between(1, 100_000))
    .default(1000),
  logLevel: Setting.enum(
    "app.log.level",
    ["debug", "info", "warn", "error"],
    "Lowest level the framework's logger writes: debug, info, warn or error.",
  ).default("info"),
  logFormat: Setting.enum(
    "app.log.format",
    ["json", "text"],
    "Format of the framework's log lines: json, or text (local and test only).",
  ).default("json"),
} as const;

export const App = {
  declare(opts: AppDeclareOptions): Declaring {
    const declarations: DeclaredSetting[] = [];
    const migrationSets: MigrationSetRef[] = [];
    const claims: ComponentClaim[] = [{ module: CORE, component: "app" }];
    const legacyClaims: ComponentClaim[] = [];
    const declarationCommands = new Map<string, { readonly module: string; readonly run: DeclarationCommandRun }>();
    const declarationProblems: StartupProblem[] = [];

    const registerSetting = <T, P extends Presence>(
      moduleId: string,
      spec: SettingSpec<T, P>,
    ): SettingHandle<T, P> => {
      declarations.push({ module: moduleId, spec });
      return { key: spec.key, spec };
    };

    const core = {
      drain: registerSetting(CORE, coreSettings.drain),
      healthTimeout: registerSetting(CORE, coreSettings.healthTimeout),
      critical: registerSetting(CORE, coreSettings.critical),
      informational: registerSetting(CORE, coreSettings.informational),
      metricsDriver: registerSetting(CORE, coreSettings.metricsDriver),
      maxSeries: registerSetting(CORE, coreSettings.maxSeries),
      logLevel: registerSetting(CORE, coreSettings.logLevel),
      logFormat: registerSetting(CORE, coreSettings.logFormat),
    };
    declarationCommands.set("list", {
      module: CORE,
      run: async (args, out) => {
        const declared = [...declarationCommands].map(([name, c]) => ({ name, module: c.module, phase: "declaration" as const }));
        out.write(listText([{ name: "serve", module: CORE, phase: "default" }, ...declared], args));
        return 0;
      },
    });
    declarationCommands.set("config-schema", {
      module: CORE,
      run: async (args, out) => {
        out.write(configSchemaText(declarations, args));
        return 0;
      },
    });

    return {
      module<H>(mod: Module<H>): H {
        const d: Declarations = {
          moduleId: mod.id,
          setting: (spec) => registerSetting(mod.id, spec),
          migrations: (migs) => {
            migrationSets.push({ module: mod.id, migrations: migs });
          },
          declarationCommand: (name, run) => {
            const first = declarationCommands.get(name);
            if (name === "serve") {
              declarationProblems.push({ module: mod.id, key: `command ${name}`, message: "the name 'serve' is reserved" });
            } else if (first !== undefined) {
              declarationProblems.push({
                module: mod.id,
                key: `command ${name}`,
                message: `claimed twice (first by module '${first.module}')`,
              });
            } else {
              declarationCommands.set(name, { module: mod.id, run });
            }
          },
          claimComponent: (component) => {
            claims.push({ module: mod.id, component });
          },
          claimLegacyComponent: (component) => {
            legacyClaims.push({ module: mod.id, component });
          },
        };
        return mod.declare(d);
      },

      declarationCommand: (name) => declarationCommands.get(name)?.run,
      declarationCommandNames: () => [...declarationCommands.keys()],
      problems: declarationProblems,

      async configure(): Promise<Result<Configured, StartupError>> {
        if (declarationProblems.length > 0) return err(startupError(declarationProblems));
        const fs = opts.fs ?? nodeFileSystem();
        const env = opts.env ?? processEnvironment();
        const clock = opts.clock ?? systemClock();
        const cryptoPort = opts.crypto ?? nodeCrypto();
        const signals = opts.signals ?? processSignals();

        const cfgRes = await loadConfig({
          declarations,
          fs,
          env,
          claims,
          legacyClaims,
          removed: FRAMEWORK_REMOVED_KEYS,
          ...(opts.configDir !== undefined ? { configDir: opts.configDir } : {}),
          ...(opts.defaults !== undefined ? { defaults: opts.defaults } : {}),
        });
        if (!cfgRes.ok) return cfgRes;
        const config = cfgRes.value;

        const problems: StartupProblem[] = [];
        const problem = (key: string, message: string): void => {
          problems.push({ module: CORE, key, message: `module '${CORE}': key '${key}': ${message}` });
        };
        const critical = config.get(core.critical);
        const informational = config.get(core.informational);
        for (const name of informational) {
          if (critical.includes(name)) {
            problem("app.health.informational", `names check '${name}', which app.health.critical names too`);
          }
        }
        const format = config.get(core.logFormat);
        if (opts.logger === undefined && format === "text" && config.appEnv !== "local" && config.appEnv !== "test") {
          problem("app.log.format", `text is allowed only when APP_ENV is local or test, and it is ${config.appEnv}`);
        }
        if (problems.length > 0) return err(startupError(problems));
        // a logger given in code is used as it is
        const logger =
          opts.logger ?? (format === "text" ? textLogger : jsonLogger)({ clock, level: config.get(core.logLevel) });
        // once configuration has loaded, before any module is built: a file that is ignored or a name that is no setting,
        // and one warning per legacy spelling; never a value
        for (const w of config.warnings) logger.warn(w);
        for (const u of config.legacyUses) {
          logger.warn(`configuration key '${u.legacyKey}' is a legacy spelling of '${u.key}'; rename it`, {
            legacyKey: u.legacyKey,
            key: u.key,
            source: u.source,
            declaredBy: u.module,
          });
        }

        const drainMs = Number(config.get(core.drain) / 1_000_000n);
        const health = new HealthRegistry({
          timeoutMs: Number(config.get(core.healthTimeout) / 1_000_000n),
          criticalOverrides: critical,
          informationalOverrides: informational,
        });

        const metrics: Metrics =
          config.get(core.metricsDriver) === "NOOP"
            ? new NoopMetrics()
            : new MemoryMetrics({ maxSeries: config.get(core.maxSeries), logger });

        const background = new Background({ health, metrics, logger, clock });
        const ids = new Ids(clock);

        const startHooks: { name: string; fn: () => Promise<Result<void, StartupError>> }[] = [];
        const shutdownHooks: { name: string; fn: () => Promise<void> }[] = [];
        const commands = new Map<string, Command>();

        const boot: Boot = {
          appName: opts.name,
          appEnv: config.appEnv,
          config,
          health,
          background,
          spans: createSpanControl(),
          metrics,
          ids,
          clock,
          crypto: cryptoPort,
          fs,
          env,
          logger,
          migrationSets,
          read<T>(handle: SettingHandle<T, Presence>): T {
            return config.get(handle as SettingHandle<T, "present">);
          },
          onStarted(name, fn) {
            startHooks.push({ name, fn });
          },
          onShutdown(name, fn) {
            shutdownHooks.push({ name, fn });
          },
          command(cmd) {
            commands.set(cmd.name, cmd);
          },
        };

        return ok({
          appName: opts.name,
          config,
          boot,
          startHooks,
          shutdownHooks,
          commands,
          drainMs,
          signals,
        });
      },
    };
  },
} as const;

/** What a step of the start threw, in the shape of a start-up error, so that it is reported as one. */
function thrownAtStart(step: string, thrown: unknown): StartupError {
  return startupError([`${step} failed: ${thrown instanceof Error ? thrown.message : String(thrown)}`]);
}

async function attempted<T>(step: string, fn: () => Promise<Result<T, StartupError>>): Promise<Result<T, StartupError>> {
  try {
    return await fn();
  } catch (e: unknown) {
    return err(thrownAtStart(step, e));
  }
}

/**
 * Runs the application: a declaration-phase command, or `build` and then a command or the server until the
 * shutdown signal. Returns the exit code.
 *
 * Whatever ends it once `build` has begun, a throw included, the shutdown hooks registered so far run in
 * reverse order. Each may take `app.shutdown.drain`: one that takes longer is logged as overrun and left
 * behind, and the next one runs (core contract section 1).
 */
export async function launch(
  app: Declaring,
  args: readonly string[],
  build: (boot: Boot) => Promise<Result<Serve, StartupError>>,
): Promise<number> {
  // a declaration-phase command runs before anything is configured or built
  const first = args[0];
  const declared = first !== undefined ? app.declarationCommand(first) : undefined;
  if (declared !== undefined) {
    if (app.problems.length > 0) {
      process.stderr.write(`${formatStartupError(startupError(app.problems))}\n`);
      return 1;
    }
    try {
      return await declared(args.slice(1), { write: (text) => void process.stdout.write(text) });
    } catch (e: unknown) {
      process.stderr.write(`command ${first} failed: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  }
  const configuredRes = await app.configure();
  if (!configuredRes.ok) {
    process.stderr.write(`${formatStartupError(configuredRes.error)}\n`);
    return 1;
  }
  const configured = configuredRes.value;
  const { boot, startHooks, shutdownHooks, commands, drainMs, signals } = configured;

  const stopStep = async (step: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (e: unknown) {
      boot.logger.error("shutdown hook failed", { hook: step, error: e instanceof Error ? e.message : String(e) });
    }
  };
  const runShutdown = async (): Promise<void> => {
    for (const hook of shutdownHooks.toReversed()) {
      const ran = stopStep(hook.name, async () => hook.fn());
      let timer: ReturnType<typeof setTimeout> | undefined;
      const overrun = new Promise<true>((resolve) => (timer = setTimeout(() => resolve(true), drainMs)));
      if ((await Promise.race([ran, overrun])) === true) {
        boot.logger.warn("shutdown hook overran app.shutdown.drain; the next one runs", { hook: hook.name, drain_ms: drainMs });
      }
      clearTimeout(timer);
    }
  };
  const failStart = async (error: StartupError): Promise<number> => {
    process.stderr.write(`${formatStartupError(error)}\n`);
    await runShutdown();
    return 1;
  };

  const serveRes = await attempted("building the application", () => build(boot));
  if (!serveRes.ok) return failStart(serveRes.error);

  // Command mode: if first arg matches a registered command, run it and exit without started hooks or loops
  const firstArg = args[0];
  if (firstArg !== undefined && commands.has(firstArg)) {
    const cmd = commands.get(firstArg)!;
    try {
      return await cmd.run(args.slice(1));
    } finally {
      await runShutdown();
    }
  }

  if (firstArg !== undefined && firstArg !== "serve") {
    const known = ["serve", ...app.declarationCommandNames(), ...commands.keys()];
    process.stderr.write(`Unknown command "${firstArg}" (available: ${[...new Set(known)].sort().join(", ")})\n`);
    await runShutdown();
    return 2;
  }

  // Run started hooks in order
  for (const hook of startHooks) {
    const res = await attempted(`start hook '${hook.name}'`, () => hook.fn());
    if (!res.ok) return failStart(res.error);
  }

  // Start background loops after every started hook
  boot.background.startAll();

  // Start serving
  const listeningRes = await attempted("starting the server", () => serveRes.value.start());
  if (!listeningRes.ok) {
    await stopStep("background loops", () => boot.background.stopAll(drainMs));
    return failStart(listeningRes.error);
  }
  const runningServer = listeningRes.value;

  // Wait for shutdown signal
  await new Promise<void>((resolve) => {
    const unsub = signals.onShutdownSignal(() => {
      unsub();
      resolve();
    });
  });

  // Shutdown order: loops first, then server drain, then shutdown hooks in reverse
  await stopStep("background loops", () => boot.background.stopAll(drainMs));
  await stopStep("server", () => runningServer.close(drainMs));
  await runShutdown();
  return 0;
}
