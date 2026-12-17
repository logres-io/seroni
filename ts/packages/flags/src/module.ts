import {
  err,
  ok,
  startupError,
  type Boot,
  type Declarations,
  type Module,
  type Result,
  type StartupError,
  type StartupProblem,
} from "@seroni/core";
import {
  MODULE_ID,
  toFlagDefinition,
  tracingCaptureDefinition,
  validateFlagDefinition,
  type FlagDeclaration,
  type FlagDefinition,
} from "./flag.ts";
import { Flags } from "./flags.ts";
import { FLAGS_MIGRATIONS } from "./postgres.ts";
import type { FlagsDriver } from "./source.ts";

/** Cold-start error policy when initial snapshot refresh fails (`docs/contracts/flags.md` §5.1). */
export const BOOT_ERROR_POLICIES = ["use_defaults_and_retry", "fail_boot"] as const;
export type BootErrorPolicy = (typeof BOOT_ERROR_POLICIES)[number];

export interface FlagsHandles {
  readonly definitions: readonly FlagDefinition[];
  readonly declarationProblems: readonly StartupProblem[];
}

export interface FlagsModuleOptions {
  /** Whether to register the `flags` PostgreSQL migration set (`V0001__create_feature_flags.sql`). */
  readonly registerMigrations?: boolean;
}

/**
 * Creates the `@seroni/flags` framework module: it claims the `flags` component, validates the
 * application's flag declarations, and appends the built-in `tracing-capture` flag
 * (`docs/contracts/flags.md` §2).
 *
 * Applications declaring `tracing-capture` themselves or duplicate keys fail startup cleanly in
 * `buildFlags(...)`.
 */
export function createFlagsModule(
  declarations: readonly FlagDeclaration[],
  opts?: FlagsModuleOptions,
): Module<FlagsHandles> {
  return {
    id: MODULE_ID,
    declare(d: Declarations): FlagsHandles {
      d.claimComponent("flags"); // no key under it: the behaviour is set in code
      if (opts?.registerMigrations) {
        d.migrations(FLAGS_MIGRATIONS);
      }

      const allRaw: FlagDefinition[] = [
        ...declarations.map(toFlagDefinition),
        tracingCaptureDefinition(),
      ];

      const seen = new Set<string>();
      const validDefs: FlagDefinition[] = [];
      const problems: StartupProblem[] = [];

      for (const raw of allRaw) {
        const res = validateFlagDefinition(raw);
        if (!res.ok) {
          problems.push({
            module: MODULE_ID,
            key: raw.key || "flags",
            message: res.error.message,
          });
          continue;
        }
        if (seen.has(res.value.key)) {
          problems.push({
            module: MODULE_ID,
            key: res.value.key,
            message: `duplicate feature flag key '${res.value.key}'`,
          });
          continue;
        }
        seen.add(res.value.key);
        validDefs.push(res.value);
      }

      return {
        definitions: validDefs,
        declarationProblems: problems,
      };
    },
  };
}

export interface BuildFlagsOptions {
  /** Backing flag driver (`memoryFlagsDriver`, `postgresFlagsDriver`, `redisFlagsDriver`, `platformFlagsDriver`). */
  readonly driver?: FlagsDriver;
  /** Fallback polling interval (default 30 s). */
  readonly pollIntervalMs?: number;
  /** Snapshot age after which the informational health check reports down (default 5 min). */
  readonly staleThresholdMs?: number;
  /** Cold start when the first load fails (default `use_defaults_and_retry`). */
  readonly bootError?: BootErrorPolicy;
  /** Whether to call `driver.manager.syncDefinitions` at boot (default `true` when manager present). */
  readonly syncDefinitions?: boolean;
  /**
   * Whether to register `fw_tracing_capture_clients` and `fw_tracing_capture_all` gauges on
   * `boot.metrics` (default `false` so `@seroni/trace`'s `tracer.attachFlags` can own them
   * without double registration).
   */
  readonly registerTracingCaptureGauges?: boolean;
}

/**
 * Wires the `Flags` runtime into `boot`:
 * - validates declared flags and settings;
 * - syncs definitions if a manager is present;
 * - performs initial snapshot refresh (honouring `use-defaults-and-retry` vs `fail-boot`);
 * - registers metrics, informational health check `"flags"`, and `onStarted`/`onShutdown` hooks.
 */
export async function buildFlags(
  boot: Boot,
  handles: FlagsHandles,
  opts: BuildFlagsOptions = {},
): Promise<Result<Flags, StartupError>> {
  const problems: StartupProblem[] = [...handles.declarationProblems];
  if (!opts.driver) {
    return err(
      startupError([
        ...problems,
        {
          module: MODULE_ID,
          key: "flags.driver",
          message:
            "missing flag store driver; pass driver (for example postgresFlagsDriver(db), redisFlagsDriver(redis), platformFlagsDriver(...), or memoryFlagsDriver() in tests)",
        },
      ]),
    );
  }

  if (problems.length > 0) return err(startupError(problems));
  const bootError = opts.bootError ?? "use_defaults_and_retry";

  if (opts.syncDefinitions !== false && opts.driver.manager && handles.definitions.length > 0) {
    const syncRes = await opts.driver.manager.syncDefinitions(handles.definitions);
    if (!syncRes.ok) {
      if (bootError === "fail_boot") {
        return err(
          startupError([
            {
              module: MODULE_ID,
              key: "flags.sync",
              message: `flags: sync definitions failed: ${syncRes.error.message}`,
            },
          ]),
        );
      }
      boot.logger.warn(
        "feature flags cold-start definition sync failed; continuing with code defaults",
        { driver: opts.driver.name, error: syncRes.error.message },
      );
    }
  }

  const flagsRes = Flags.create(handles.definitions, opts.driver.source, {
    ...(opts.driver.manager !== undefined ? { manager: opts.driver.manager } : {}),
    driverName: opts.driver.name,
    clock: boot.clock,
    logger: boot.logger,
    metrics: boot.metrics,
    ...(opts.pollIntervalMs !== undefined ? { pollIntervalMs: opts.pollIntervalMs } : {}),
    ...(opts.staleThresholdMs !== undefined ? { staleThresholdMs: opts.staleThresholdMs } : {}),
  });
  if (!flagsRes.ok) return flagsRes;
  const flags = flagsRes.value;

  const refreshRes = await flags.refresh();
  if (!refreshRes.ok) {
    if (bootError === "fail_boot") {
      return err(
        startupError([
          {
            module: MODULE_ID,
            key: "flags",
            message: `flags: initial refresh failed: ${refreshRes.error.message}`,
          },
        ]),
      );
    }
    boot.logger.warn(
      "feature flags cold-start refresh failed; serving code defaults until recovered",
      { driver: opts.driver.name, error: refreshRes.error.message },
    );
  }

  if (opts.registerTracingCaptureGauges) {
    flags.registerTracingCaptureGauges(boot.metrics);
  }

  boot.health.add(MODULE_ID, "informational", flags.healthCheck);
  boot.onStarted(MODULE_ID, async () => {
    flags.start();
    return ok(undefined);
  });
  boot.onShutdown(MODULE_ID, async () => {
    await flags.stop();
  });

  return ok(flags);
}
