import {
  Setting,
  type ClientId,
  type Declarations,
  type Module,
  type SettingHandle,
} from "@seroni/core";
import type { RunView } from "@seroni/longrun";
import type { UseCaseError } from "@seroni/usecase";
import type { ExportFile } from "./hooks.ts";
import { CLIENT_LIFECYCLE_MIGRATIONS, MODULE_ID } from "./migrations.ts";

// ---------------------------------------------------------------------------
// Constants & Defaults (contract §§4, 11, 13)
// ---------------------------------------------------------------------------

export const DEFAULT_BASE_PATH = "/api";
export const RECONCILE_LOOP_NAME = "client-lifecycle-reconcile";
export const FILL_LOOP_NAME = "client-lifecycle-fill";
export const RECONCILE_LOCK_NAME = "client-lifecycle-reconcile";

export const NS_PER_SEC = 1_000_000_000n;
export const NS_PER_MIN = 60n * NS_PER_SEC;
export const NS_PER_HOUR = 60n * NS_PER_MIN;
export const NS_PER_DAY = 24n * NS_PER_HOUR;

export const DEFAULT_RECONCILE_INTERVAL_NS = 1n * NS_PER_HOUR;
export const DEFAULT_CACHE_TTL_NS = 15n * NS_PER_SEC;
export const DEFAULT_UNKNOWN_RECHECK_NS = 1n * NS_PER_MIN;
export const DEFAULT_SUSPENDED_DEFER_NS = 15n * NS_PER_MIN;
export const DEFAULT_TRANSITION_ATTEMPTS = 5;
export const DEFAULT_PURGE_LEAD_NS = 72n * NS_PER_HOUR;
export const DEFAULT_MIN_WAIT_NS = 30n * NS_PER_DAY;
export const DEFAULT_BACKUP_RETENTION_NS = 30n * NS_PER_DAY;
export const DEFAULT_EXPORT_LINK_EXPIRY_NS = 5n * NS_PER_MIN;

export const FILL_INTERVAL_MS = 15_000;
export const RETRY_LATER_MS = 60_000;
export const MAX_CACHE_ENTRIES = 10_000;
export const MAX_STATIC_STEPS = 100_000;
export const UC_RETRY_ATTEMPTS = 3;
export const UC_RETRY_BACKOFF_MS = 20;
export const PROOF_ID_PREFIX = "cpg";

export const LITERAL_PATH_RE = /^(\/[A-Za-z0-9._~-]+)+$/;
export const APP_CODE_RE = /^[a-z][a-z0-9-]*$/;
export const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]*$/;

// ---------------------------------------------------------------------------
// Settings & Module declaration (contract §11)
// ---------------------------------------------------------------------------

export const ClientLifecycleSettings = {
  RECONCILE_INTERVAL: Setting.duration(
    "client-lifecycle.reconcile-interval",
    "How often the reconcile compares the registry with the platform's listing and repairs what a lost message left (1m to 24h).",
  ).default(DEFAULT_RECONCILE_INTERVAL_NS),
  CACHE_TTL: Setting.duration(
    "client-lifecycle.cache-ttl",
    "How long a replica may use a client's state without reading the table (1s to 5m).",
  ).default(DEFAULT_CACHE_TTL_NS),
  UNKNOWN_RECHECK: Setting.duration(
    "client-lifecycle.unknown-recheck",
    "The shortest time between two questions to the platform about one client that has no row (10s to 1h).",
  ).default(DEFAULT_UNKNOWN_RECHECK_NS),
  SUSPENDED_DEFER: Setting.duration(
    "client-lifecycle.suspended-defer",
    "The delay answered to a delivery for a client that is held (1m to 24h).",
  ).default(DEFAULT_SUSPENDED_DEFER_NS),
  TRANSITION_ATTEMPTS: Setting.integer(
    "client-lifecycle.transition-attempts",
    "How often the reconcile starts a failed transition again before it waits for an operator (1 to 100).",
  ).default(DEFAULT_TRANSITION_ATTEMPTS),
  PURGE_LEAD: Setting.duration(
    "client-lifecycle.purge-lead",
    "How long before the platform's date the purge starts (1h to 30 days).",
  ).default(DEFAULT_PURGE_LEAD_NS),
  MIN_WAIT: Setting.duration(
    "client-lifecycle.min-wait",
    "The shortest time between an announcement and a purge without an operator's confirmation (0 to 90 days; 0 only when APP_ENV is local or test).",
  ).default(DEFAULT_MIN_WAIT_NS),
  BACKUP_RETENTION: Setting.duration(
    "client-lifecycle.backup-retention",
    "The retention of the application's own database backups, used for the proof's date (0 to 720h).",
  ).default(DEFAULT_BACKUP_RETENTION_NS),
  EXPORT_LINK_EXPIRY: Setting.duration(
    "client-lifecycle.export-link-expiry",
    "How long a signed URL of an export file is valid (1s to 1h).",
  ).default(DEFAULT_EXPORT_LINK_EXPIRY_NS),
} as const;

export interface ClientLifecycleDeclared {
  readonly reconcileInterval: SettingHandle<bigint, "present">;
  readonly cacheTtl: SettingHandle<bigint, "present">;
  readonly unknownRecheck: SettingHandle<bigint, "present">;
  readonly suspendedDefer: SettingHandle<bigint, "present">;
  readonly transitionAttempts: SettingHandle<number, "present">;
  readonly purgeLead: SettingHandle<bigint, "present">;
  readonly minWait: SettingHandle<bigint, "present">;
  readonly backupRetention: SettingHandle<bigint, "present">;
  readonly exportLinkExpiry: SettingHandle<bigint, "present">;
}

/** Module declaring `client-lifecycle.*` settings and `fw_clients` / `fw_client_purges` migrations. */
export const ClientLifecycleModule: Module<ClientLifecycleDeclared> = {
  id: MODULE_ID,
  declare(d: Declarations): ClientLifecycleDeclared {
    d.migrations(CLIENT_LIFECYCLE_MIGRATIONS);
    return {
      reconcileInterval: d.setting(ClientLifecycleSettings.RECONCILE_INTERVAL),
      cacheTtl: d.setting(ClientLifecycleSettings.CACHE_TTL),
      unknownRecheck: d.setting(ClientLifecycleSettings.UNKNOWN_RECHECK),
      suspendedDefer: d.setting(ClientLifecycleSettings.SUSPENDED_DEFER),
      transitionAttempts: d.setting(ClientLifecycleSettings.TRANSITION_ATTEMPTS),
      purgeLead: d.setting(ClientLifecycleSettings.PURGE_LEAD),
      minWait: d.setting(ClientLifecycleSettings.MIN_WAIT),
      backupRetention: d.setting(ClientLifecycleSettings.BACKUP_RETENTION),
      exportLinkExpiry: d.setting(ClientLifecycleSettings.EXPORT_LINK_EXPIRY),
    };
  },
};

// ---------------------------------------------------------------------------
// Public error & summary types
// ---------------------------------------------------------------------------

export type LifecycleError =
  | { readonly kind: "database"; readonly message: string }
  | { readonly kind: "platform"; readonly message: string }
  | { readonly kind: "use-case"; readonly error: UseCaseError }
  | { readonly kind: "no-source"; readonly message: string }
  | { readonly kind: "internal"; readonly message: string };

export const LifecycleErrors = {
  database(message: string): LifecycleError {
    return { kind: "database", message: `clientlifecycle database error: ${message}` };
  },
  platform(message: string): LifecycleError {
    return { kind: "platform", message: `clientlifecycle platform error: ${message}` };
  },
  useCase(error: UseCaseError): LifecycleError {
    return { kind: "use-case", error };
  },
  noSource(): LifecycleError {
    return {
      kind: "no-source",
      message: "clientlifecycle: no platform to ask: the clients are named in code",
    };
  },
  internal(message: string): LifecycleError {
    return { kind: "internal", message: `clientlifecycle internal error: ${message}` };
  },
} as const;

export function lifecycleErrorText(e: LifecycleError): string {
  return e.kind === "use-case" ? e.error.message : e.message;
}

/** Summary of one reconciliation pass (contract §4.3). */
export interface Reconciled {
  readonly listed: number;
  readonly differences: number;
  readonly failures: number;
  readonly purges: number;
  readonly reports: number;
}

/** Latest export of a client: its long-run view and, once succeeded, its manifest files. */
export interface ExportView {
  readonly run: RunView;
  readonly files: readonly ExportFile[];
}

/** Outcome of resolving an export file for download. */
export type ExportFileDownload =
  | { readonly kind: "redirect"; readonly location: string }
  | {
      readonly kind: "bytes";
      readonly content: Uint8Array;
      readonly contentType: string;
      readonly fileName: string;
    };

export interface PurgePrefixConfig {
  readonly store: string;
  readonly of: (client: ClientId) => string;
}

