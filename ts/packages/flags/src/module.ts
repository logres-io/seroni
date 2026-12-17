import {
  Setting,
  err,
  ok,
  startupError,
  type Boot,
  type ConfigSnapshot,
  type Declarations,
  type Module,
  type Result,
  type SettingHandle,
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
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STALE_THRESHOLD_MS,
  Flags,
} from "./flags.ts";
import { FLAGS_MIGRATIONS } from "./postgres.ts";
import { DEFAULT_REDIS_PREFIX, MAX_REDIS_PREFIX_LENGTH } from "./redis.ts";
import type { FlagsDriver } from "./source.ts";

/** Cold-start error policy when initial snapshot refresh fails (`docs/contracts/flags.md` §5.1). */
export const BOOT_ERROR_POLICIES = ["use_defaults_and_retry", "fail_boot"] as const;
export type BootErrorPolicy = (typeof BOOT_ERROR_POLICIES)[number];

/** Declared configuration settings for `@seroni/flags`. */
export const flagsSettings = {
  POLL_INTERVAL: Setting.duration(
    "flags.poll-interval",
    "Periodic fallback polling interval for feature flag snapshots.",
  ).default(BigInt(DEFAULT_POLL_INTERVAL_MS) * 1_000_000n),

  STALE_THRESHOLD: Setting.duration(
    "flags.stale-threshold",
    "Snapshot age after which the informational flags health check reports degraded.",
  ).default(BigInt(DEFAULT_STALE_THRESHOLD_MS) * 1_000_000n),

  BOOT_ERROR: Setting.enum(
    "flags.boot-error",
    BOOT_ERROR_POLICIES,
    "Cold-start behavior when initial snapshot load fails: use_defaults_and_retry or fail_boot.",
  ).default("use_defaults_and_retry"),

  REDIS_PREFIX: Setting.string(
    "flags.redis.prefix",
    "Key and Pub/Sub channel prefix for the Redis feature-flag driver.",
  ).default(DEFAULT_REDIS_PREFIX),
} as const;

export interface FlagsHandles {
  readonly pollInterval: SettingHandle<bigint, "present">;
  readonly staleThreshold: SettingHandle<bigint, "present">;
  readonly bootError: SettingHandle<BootErrorPolicy, "present">;
  readonly redisPrefix: SettingHandle<string, "present">;
  readonly definitions: readonly FlagDefinition[];
  readonly declarationProblems: readonly StartupProblem[];
}

export interface FlagsModuleOptions {
  /** Whether to register the `flags` PostgreSQL migration set (`V0001__create_feature_flags.sql`). */
  readonly registerMigrations?: boolean;
}

/**
 * Creates the `@seroni/flags` framework module declaring `flags.*` settings, validating
 * application flag declarations, and appending the built-in `tracing-capture` flag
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
      const pollInterval = d.setting(flagsSettings.POLL_INTERVAL);
      const staleThreshold = d.setting(flagsSettings.STALE_THRESHOLD);
      const bootError = d.setting(flagsSettings.BOOT_ERROR);
      const redisPrefix = d.setting(flagsSettings.REDIS_PREFIX);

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
        pollInterval,
        staleThreshold,
        bootError,
        redisPrefix,
        definitions: validDefs,
        declarationProblems: problems,
      };
    },
  };
}

export interface ResolvedFlagsConfig {
  readonly pollIntervalMs: number;
  readonly staleThresholdMs: number;
  readonly bootError: BootErrorPolicy;
  readonly redisPrefix: string;
}

/** Resolves and validates `flags.*` settings into a `ResolvedFlagsConfig`. */
export function resolveFlagsConfig(
  handles: FlagsHandles,
  config: ConfigSnapshot,
): Result<ResolvedFlagsConfig, StartupError> {
  const problems: StartupProblem[] = [...handles.declarationProblems];

  const pollNs = config.get(handles.pollInterval);
  if (pollNs <= 0n) {
    problems.push({
      module: MODULE_ID,
      key: "flags.poll-interval",
      message: "must be greater than 0s",
    });
  }

  const staleNs = config.get(handles.staleThreshold);
  if (staleNs <= 0n) {
    problems.push({
      module: MODULE_ID,
      key: "flags.stale-threshold",
      message: "must be greater than 0s",
    });
  }

  const redisPrefix = config.get(handles.redisPrefix);
  let prefixLen = 0;
  for (const _ of redisPrefix) prefixLen++;
  if (redisPrefix.trim().length === 0 || prefixLen > MAX_REDIS_PREFIX_LENGTH) {
    problems.push({
      module: MODULE_ID,
      key: "flags.redis.prefix",
      message: `must not be blank and must be at most ${MAX_REDIS_PREFIX_LENGTH} characters`,
    });
  }

  if (problems.length > 0) {
    return err(startupError(problems));
  }

  return ok({
    pollIntervalMs: Number(pollNs / 1_000_000n),
    staleThresholdMs: Number(staleNs / 1_000_000n),
    bootError: config.get(handles.bootError),
    redisPrefix,
  });
}

export interface BuildFlagsOptions {
  /** Backing flag driver (`memoryFlagsDriver`, `postgresFlagsDriver`, `redisFlagsDriver`, `platformFlagsDriver`). */
  readonly driver?: FlagsDriver;
  /** Override `flags.poll-interval` (ms). */
  readonly pollIntervalMs?: number;
  /** Override `flags.stale-threshold` (ms). */
  readonly staleThresholdMs?: number;
  /** Override `flags.boot-error`. */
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
  const cfgRes = resolveFlagsConfig(handles, boot.config);
  if (!cfgRes.ok) return cfgRes;
  const cfg = cfgRes.value;

  if (!opts.driver) {
    return err(
      startupError([
        {
          module: MODULE_ID,
          key: "flags.driver",
          message:
            "missing flag store driver; pass driver (for example postgresFlagsDriver(db), redisFlagsDriver(redis), platformFlagsDriver(...), or memoryFlagsDriver() in tests)",
        },
      ]),
    );
  }

  const pollIntervalMs = opts.pollIntervalMs ?? cfg.pollIntervalMs;
  const staleThresholdMs = opts.staleThresholdMs ?? cfg.staleThresholdMs;
  const bootError = opts.bootError ?? cfg.bootError;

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
    pollIntervalMs,
    staleThresholdMs,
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
