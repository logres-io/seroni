import { Background } from "./background.ts";
import { systemClock, type Clock } from "./clock.ts";
import {
  FRAMEWORK_REMOVED_KEYS,
  loadConfig,
  Setting,
  type ComponentClaim,
  type ConfigSnapshot,
  type DeclaredSetting,
  type InstanceSectionSpec,
  type InstancesHandle,
  type Presence,
  type SettingHandle,
  type SettingSpec,
} from "./config.ts";
import { HealthRegistry, type Health } from "./health.ts";
import { jsonLogger, type Logger } from "./logger.ts";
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
  /** Declares an instance section (`<path>.default`, `<path>.instances.<name>.<key>`), read with `boot.config.instances(path)`. */
  instances(section: Omit<InstanceSectionSpec, "module">): InstancesHandle;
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
  readonly configDir?: string;
  readonly fs?: FileSystemPort;
  readonly env?: EnvironmentPort;
  readonly clock?: Clock;
  readonly crypto?: CryptoPort;
  readonly signals?: SignalsPort;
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

const APP_SHUTDOWN_DRAIN = Setting.duration("app.shutdown.drain", "Graceful shutdown drain timeout").default(
  15_000_000_000n,
);
const APP_HEALTH_TIMEOUT = Setting.duration("app.health.timeout", "Health check timeout").default(
  5_000_000_000n,
);
const APP_HEALTH_CRITICAL = Setting.stringList(
  "app.health.critical",
  "Health checks forced to critical",
).default([]);
const APP_HEALTH_INFO = Setting.stringList(
  "app.health.informational",
  "Health checks forced to informational",
).default([]);
const APP_METRICS_DRIVER = Setting.enum(
  "app.metrics.driver",
  ["memory", "noop"] as const,
  "Metrics driver",
).default("memory");
const APP_METRICS_MAX_SERIES = Setting.integer(
  "app.metrics.max-series",
  "Maximum series per metric family",
).default(1000);

export const App = {
  declare(opts: AppDeclareOptions): Declaring {
    const declarations: DeclaredSetting[] = [];
    const migrationSets: MigrationSetRef[] = [];
    const sections: InstanceSectionSpec[] = [];
    const claims: ComponentClaim[] = [{ module: "core", component: "app" }];
    const declarationCommands = new Map<string, { readonly module: string; readonly run: DeclarationCommandRun }>();
    const declarationProblems: StartupProblem[] = [];

    const registerSetting = <T, P extends Presence>(
      moduleId: string,
      spec: SettingSpec<T, P>,
    ): SettingHandle<T, P> => {
      declarations.push({ module: moduleId, spec });
      return { key: spec.key, spec };
    };

    const hDrain = registerSetting("core", APP_SHUTDOWN_DRAIN);
    const hHealthTimeout = registerSetting("core", APP_HEALTH_TIMEOUT);
    const hHealthCritical = registerSetting("core", APP_HEALTH_CRITICAL);
    const hHealthInfo = registerSetting("core", APP_HEALTH_INFO);
    const hMetricsDriver = registerSetting("core", APP_METRICS_DRIVER);
    const hMetricsMaxSeries = registerSetting("core", APP_METRICS_MAX_SERIES);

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
          instances: (section) => {
            sections.push({ ...section, module: mod.id });
            return { path: section.path };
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
        const logger = opts.logger ?? jsonLogger({ clock });

        const cfgRes = await loadConfig({
          declarations,
          fs,
          env,
          sections,
          claims,
          removed: FRAMEWORK_REMOVED_KEYS,
          ...(opts.configDir !== undefined ? { configDir: opts.configDir } : {}),
        });
        if (!cfgRes.ok) return cfgRes;
        const config = cfgRes.value;

        const drainMs = Number(config.get(hDrain) / 1_000_000n);
        const healthTimeoutMs = Number(config.get(hHealthTimeout) / 1_000_000n);
        const health = new HealthRegistry({
          timeoutMs: healthTimeoutMs,
          criticalOverrides: config.get(hHealthCritical),
          informationalOverrides: config.get(hHealthInfo),
        });

        const metricsDriver = config.get(hMetricsDriver);
        const metrics: Metrics =
          metricsDriver === "noop"
            ? new NoopMetrics()
            : new MemoryMetrics({ maxSeries: config.get(hMetricsMaxSeries), logger });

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

  const runShutdown = async (): Promise<void> => {
    for (let i = shutdownHooks.length - 1; i >= 0; i--) {
      const hook = shutdownHooks[i]!;
      try {
        await hook.fn();
      } catch (e: unknown) {
        boot.logger.error("shutdown hook failed", {
          hook: hook.name,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
  };

  const serveRes = await build(boot);
  if (!serveRes.ok) {
    process.stderr.write(`${formatStartupError(serveRes.error)}\n`);
    await runShutdown();
    return 1;
  }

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
    const res = await hook.fn();
    if (!res.ok) {
      process.stderr.write(`${formatStartupError(res.error)}\n`);
      await runShutdown();
      return 1;
    }
  }

  // Start background loops after every started hook
  boot.background.startAll();

  // Start serving
  const listeningRes = await serveRes.value.start();
  if (!listeningRes.ok) {
    process.stderr.write(`${formatStartupError(listeningRes.error)}\n`);
    await boot.background.stopAll(drainMs);
    await runShutdown();
    return 1;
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
  await boot.background.stopAll(drainMs);
  await runningServer.close(drainMs);
  await runShutdown();
  return 0;
}
