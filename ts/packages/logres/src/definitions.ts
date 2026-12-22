import { err, ok, type Result } from "@seroni/core";
import { isJobType, type JobType } from "@seroni/usecase";
import { permissionMatches } from "./platform-http.ts";
import type { PlatformError } from "./platform-http.ts";

// ---------------------------------------------------------------------------
// 13 Sync Categories in Dependency Order (flowcatalyst.md §2, Rust sync.rs)
// ---------------------------------------------------------------------------

export const SYNC_CATEGORIES = [
  "roles",
  "eventTypes",
  "mailTypes",
  "connections",
  "dispatchPools",
  "subscriptions",
  "processes",
  "scheduledJobs",
  "docs",
  "push",
  "flags",
  "meters",
  "resources",
] as const;

export type SyncCategory = (typeof SYNC_CATEGORIES)[number];

export const SYNC_CATEGORY_LABELS: Readonly<Record<SyncCategory, string>> = Object.freeze({
  roles: "ROLES",
  eventTypes: "EVENT_TYPES",
  mailTypes: "MAIL_TYPES",
  connections: "CONNECTIONS",
  dispatchPools: "DISPATCH_POOLS",
  subscriptions: "SUBSCRIPTIONS",
  processes: "PROCESSES",
  scheduledJobs: "SCHEDULED_JOBS",
  docs: "DOCS",
  push: "PUSH",
  flags: "FLAGS",
  meters: "METERS",
  resources: "RESOURCES",
});

export const SYNC_CATEGORY_RESOURCES: Readonly<Record<SyncCategory, string>> = Object.freeze({
  roles: "roles",
  eventTypes: "event-types",
  mailTypes: "mail-types",
  connections: "connections",
  dispatchPools: "dispatch-pools",
  subscriptions: "subscriptions",
  processes: "processes",
  scheduledJobs: "scheduled-jobs",
  docs: "docs",
  push: "push",
  flags: "flags",
  meters: "meters",
  resources: "resources",
});

// ---------------------------------------------------------------------------
// Definition Interfaces for All 13 Categories + Permissions
// ---------------------------------------------------------------------------

export interface PermissionDef {
  readonly code: string;
  readonly description?: string;
}

export interface RoleDef {
  /** Role name: `{role}` or `{application}:{role}`. Sync sends `{role}` (short name). */
  readonly name: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly permissions: readonly string[];
  /**
   * When `true`, client administrators may assign this role (`clientManaged: true` in wire JSON).
   * Omitted when `false`/`undefined` (platform stores missing as false).
   */
  readonly clientManaged?: boolean;
}

export interface EventTypeDef {
  readonly code: string;
  readonly name: string;
  readonly description?: string;
}

export interface MailTypeDef {
  /** Four-segment `{application}:{subdomain}:{aggregate}:{message}`. */
  readonly code: string;
  readonly name: string;
  readonly description?: string;
  /** Default repeat suppression window in whole seconds (`0` off to `86400` / 24h). */
  readonly repeatWindowSeconds?: number;
}

export interface ConnectionDef {
  readonly code: string;
  readonly name: string;
  readonly description?: string;
}

export interface DispatchPoolDef {
  readonly code: string;
  readonly name: string;
  readonly description?: string;
  readonly rateLimit?: number;
  readonly concurrency?: number;
}

export type DeliveryMode = "IMMEDIATE" | "BLOCK_ON_ERROR";

export interface SubscriptionDef {
  readonly code: string;
  readonly name: string;
  readonly description?: string;
  readonly eventTypes: readonly string[];
  /** Absolute `http(s)://...` URL or same-service path `/...`. */
  readonly target: string;
  readonly connectionCode?: string;
  readonly sharedConnection?: boolean;
  /** Preferred dispatch pool code field. */
  readonly dispatchPoolCode?: string;
  /** Backwards-compatible alias for `dispatchPoolCode`. */
  readonly dispatchPool?: string;
  readonly mode?: DeliveryMode;
  readonly maxRetries?: number;
  readonly timeoutSeconds?: number;
  readonly dataOnly?: boolean;
}

export interface ProcessDef {
  /** Three-segment `{application}:{subdomain}:{process}`. */
  readonly code: string;
  readonly name: string;
  readonly description?: string;
  readonly body?: string;
  readonly diagramType?: string;
  readonly tags?: readonly string[];
}

export interface ScheduledJobDef {
  readonly code: string;
  readonly name: string;
  readonly description?: string;
  /** The one six-field cron expression of a job with a single one; every job needs `cron` or `crons`. */
  readonly cron?: string;
  /** One or more six-field cron expressions (seconds first). */
  readonly crons?: readonly string[];
  readonly timezone?: string;
  readonly payload?: unknown;
  readonly concurrent?: boolean;
  readonly tracksCompletion?: boolean;
  readonly timeoutSeconds?: number;
  readonly deliveryMaxAttempts?: number;
  readonly targetUrl?: string | null;
}

export interface DocDef {
  /** Kebab-case slug, unique in the application. */
  readonly slug: string;
  readonly title?: string;
  readonly content: string;
}

export interface PushRuleDef {
  readonly pattern: string;
  readonly requires?: readonly string[];
  readonly public?: boolean;
}

export interface PushJwks {
  readonly keys: readonly Readonly<Record<string, unknown>>[];
}

export interface PushSyncDef {
  readonly rules: readonly PushRuleDef[];
  /** Public JWKS object (`{ keys: [...] }`). Must never contain private key material (`"d"`). */
  readonly keys: PushJwks | Readonly<Record<string, unknown>>;
}

export type FlagValueType = "BOOL" | "ENUM";
export type FlagLifecycle = "RELEASE" | "EXPERIMENT" | "KILL_SWITCH" | "PERMANENT";
export type FlagGovernance = "OPERATORS_ONLY" | "CLIENT_MANAGED";

export interface FlagDef {
  readonly key: string;
  readonly valueType: FlagValueType;
  readonly allowedValues?: readonly string[];
  readonly defaultValue: boolean | string;
  readonly description?: string;
  readonly lifecycle?: FlagLifecycle;
  readonly governance?: FlagGovernance;
  readonly exposeToClient?: boolean;
  /** Optional `YYYY-MM-DD` review date. */
  readonly reviewAfter?: string;
}

export interface MeterDef {
  /** Four-segment `{application}:{subdomain}:{aggregate}:{meter}` (max 255 chars). */
  readonly code: string;
  readonly name: string;
  readonly description: string;
  /** Unit label (`[a-z][a-z0-9-]{0,31}`). */
  readonly unit: string;
}

export interface ResourceDef {
  /** Protected resource URI (canonicalized per RFC 8707). */
  readonly uri: string;
  readonly name: string;
}

export interface DefinitionsCatalog {
  readonly application: string;
  readonly permissions?: readonly PermissionDef[];
  readonly roles?: readonly RoleDef[];
  readonly eventTypes?: readonly EventTypeDef[];
  readonly mailTypes?: readonly MailTypeDef[];
  readonly connections?: readonly ConnectionDef[];
  readonly dispatchPools?: readonly DispatchPoolDef[];
  readonly subscriptions?: readonly SubscriptionDef[];
  readonly processes?: readonly ProcessDef[];
  readonly scheduledJobs?: readonly ScheduledJobDef[];
  readonly docs?: readonly DocDef[];
  readonly push?: PushSyncDef;
  readonly flags?: readonly FlagDef[];
  readonly meters?: readonly MeterDef[];
  readonly resources?: readonly ResourceDef[];
  /**
   * Job types the application sends (write-path contract section 7b), so the module lists them: one sent to
   * another application or to an address outside the platform. A job type the application receives is listed by
   * its `onJob` registration and is not declared again. Sending does not require it. Each code starts with the
   * application's code. Not sent to the platform.
   */
  readonly jobTypes?: readonly JobType<unknown>[];
}

// ---------------------------------------------------------------------------
// Sync Report Types
// ---------------------------------------------------------------------------

export type SyncMode = "APPLY" | "DRY_RUN";
export type SyncOutcomeStatus = "SYNCED" | "WOULD_SYNC" | "FAILED" | "SKIPPED";

export interface SyncCategoryOutcome {
  readonly category: SyncCategory;
  readonly status: SyncOutcomeStatus;
  readonly codes: readonly string[];
  readonly sent: number;
  readonly created: number;
  readonly updated: number;
  readonly deleted: number;
  readonly error?: string;
  readonly message?: string;
}

export interface SyncReport {
  readonly mode: SyncMode;
  readonly ok: boolean;
  readonly categories: readonly SyncCategoryOutcome[];
}

/** Formats a single category outcome line matching Go/Rust `sync` CLI output. */
export function formatSyncCategoryOutcome(outcome: SyncCategoryOutcome): string {
  const label = SYNC_CATEGORY_LABELS[outcome.category].padEnd(15, " ");
  const status = outcome.status.padEnd(10, " ");
  let line = `${label} ${status}`;
  if (outcome.status === "SYNCED") {
    line += ` sent=${outcome.sent} created=${outcome.created} updated=${outcome.updated} deleted=${outcome.deleted}`;
  } else if (outcome.status === "WOULD_SYNC") {
    line +=
      outcome.codes.length === 0
        ? " would send 0"
        : ` would send ${outcome.sent}: ${outcome.codes.join(", ")}`;
  }
  const note = outcome.error ?? outcome.message;
  if (note && note.length > 0) {
    line += ` - ${note}`;
  }
  return line.trimEnd();
}

export function formatSyncReport(report: SyncReport): readonly string[] {
  return report.categories.map(formatSyncCategoryOutcome);
}

// ---------------------------------------------------------------------------
// Scheduled Job Target Resolution (conformance/flowcatalyst/job-targets.json)
// ---------------------------------------------------------------------------

export interface ScheduledJobTargetOptions {
  readonly subscriptionTargetBaseUrl?: string | null | undefined;
  readonly receiversPath?: string | undefined;
  readonly receiversEnabled?: boolean | undefined;
  readonly hasAnyScheduledJobHandler: boolean;
}

/**
 * Resolves the `targetUrl` for a scheduled job definition per `docs/contracts/flowcatalyst.md` §2
 * and `conformance/flowcatalyst/job-targets.json` (all 11 cases).
 */
export function resolveScheduledJobTarget(
  declaredTargetUrl: string | null | undefined,
  opts: ScheduledJobTargetOptions,
): Result<string | null, string> {
  const base = opts.subscriptionTargetBaseUrl
    ? opts.subscriptionTargetBaseUrl.trim().replace(/\/+$/, "")
    : "";
  const receiversPath = (opts.receiversPath ?? "/fc").trim().replace(/\/+$/, "");
  const receiversEnabled = opts.receiversEnabled ?? true;

  const trimmed = declaredTargetUrl ? declaredTargetUrl.trim() : "";

  if (trimmed.length === 0) {
    if (base.length > 0 && receiversEnabled && opts.hasAnyScheduledJobHandler) {
      return ok(`${base}${receiversPath}/scheduled-jobs`);
    }
    return ok(null);
  }

  if (trimmed.startsWith("/")) {
    if (base.length === 0) {
      return err(
        `targetUrl '${trimmed}' is a path; set logres.subscription-target-base-url`,
      );
    }
    return ok(`${base}${trimmed}`);
  }

  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host.length > 0) {
      return ok(trimmed);
    }
  } catch {
    // fall through to refusal
  }

  return err("targetUrl must be an absolute http(s) URL or a path starting with '/'");
}

// ---------------------------------------------------------------------------
// RFC 8707 Resource URI Canonicalization (MCP contract §4.4, Rust definitions.rs)
// ---------------------------------------------------------------------------

export const MAX_RESOURCE_URI_LENGTH = 500;

const RESOURCE_PATH_CHAR_RE = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/]$/;
const HEX_DIGIT_RE = /^[0-9A-Fa-f]$/;
const HOST_CHAR_RE = /^[A-Za-z0-9._-]+$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isLoopbackIpv4(host: string): boolean {
  const m = IPV4_RE.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  return a === 127;
}

function isValidIpv6Literal(host: string): boolean {
  if (!host.includes(":")) return false;
  if (!/^[0-9A-Fa-f:.]+$/.test(host)) return false;
  try {
    const parsed = new URL(`http://[${host}]/`);
    return parsed.hostname.startsWith("[");
  } catch {
    return false;
  }
}

function isLoopbackHost(host: string, ipv6: boolean): boolean {
  if (ipv6) {
    // ::1 or ::ffff:127.x.x.x or expanded 0:0:0:0:0:0:0:1
    try {
      const normalized = new URL(`http://[${host}]/`).hostname;
      if (normalized === "[::1]") return true;
      const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/i.exec(normalized);
      if (mapped) {
        const hi = parseInt(mapped[1]!, 16);
        return (hi >> 8) === 127;
      }
      return false;
    } catch {
      return false;
    }
  }
  if (host === "localhost") return true;
  return isLoopbackIpv4(host);
}

function checkResourcePath(path: string): Result<void, string> {
  let i = 0;
  while (i < path.length) {
    const ch = path[i]!;
    if (RESOURCE_PATH_CHAR_RE.test(ch)) {
      i++;
    } else if (ch === "%") {
      if (i + 2 < path.length && HEX_DIGIT_RE.test(path[i + 1]!) && HEX_DIGIT_RE.test(path[i + 2]!)) {
        i += 3;
      } else {
        return err("has a malformed percent-escape");
      }
    } else {
      return err("has a character in its path that must be percent-encoded");
    }
  }
  return ok(undefined);
}

/**
 * Canonicalizes an RFC 8707 protected resource URI per MCP contract §4.4:
 * lower-cases scheme and host, drops default ports (`:443` / `:80`) and path `"/"`,
 * allows `https` (or `http` on loopback hosts), forbids userinfo/query/fragment/non-ASCII.
 */
export function canonicalResourceUri(raw: string): Result<string, string> {
  if (raw.length === 0) return err("is empty");
  if (raw.length > 2 * MAX_RESOURCE_URI_LENGTH) return err("is too long");

  for (let i = 0; i < raw.length; i++) {
    const b = raw.charCodeAt(i);
    if (b <= 0x20 || b >= 0x7f || b === 0x5c) {
      return err("contains a space, a control character, a backslash or a character outside ASCII");
    }
  }
  if (raw.includes("#")) return err("has a fragment");
  if (raw.includes("?")) return err("has a query");

  const sepIdx = raw.indexOf("://");
  if (sepIdx <= 0) return err("is not an absolute URI with a host");
  const rawScheme = raw.slice(0, sepIdx);
  if (!/^[A-Za-z]+$/.test(rawScheme)) return err("is not an absolute URI with a host");
  const scheme = rawScheme.toLowerCase();

  const rest = raw.slice(sepIdx + 3);
  const slashIdx = rest.indexOf("/");
  const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
  const path = slashIdx >= 0 ? rest.slice(slashIdx) : "";

  if (authority.includes("@")) return err("has user information");

  let rawHost = "";
  let rawPort = "";
  let ipv6 = false;
  if (authority.startsWith("[")) {
    const end = authority.indexOf("]");
    if (end < 0) return err("has no usable host");
    rawHost = authority.slice(1, end);
    const after = authority.slice(end + 1);
    if (!isValidIpv6Literal(rawHost)) return err("has no usable host");
    if (after.length > 0) {
      if (!after.startsWith(":") || !/^\d*$/.test(after.slice(1))) {
        return err("has a malformed port");
      }
      rawPort = after.slice(1);
    }
    ipv6 = true;
  } else {
    const colonIdx = authority.indexOf(":");
    if (colonIdx >= 0) {
      rawHost = authority.slice(0, colonIdx);
      rawPort = authority.slice(colonIdx + 1);
      if (!/^\d*$/.test(rawPort)) return err("has a malformed port");
    } else {
      rawHost = authority;
    }
    if (rawHost.length === 0 || !HOST_CHAR_RE.test(rawHost)) {
      return err("has no usable host");
    }
  }

  const pathCheck = checkResourcePath(path);
  if (!pathCheck.ok) return pathCheck;

  const host = rawHost.toLowerCase();
  if (scheme === "http") {
    if (!isLoopbackHost(host, ipv6)) {
      return err("must use https (http only on localhost, 127.0.0.1 or [::1])");
    }
  } else if (scheme !== "https") {
    return err("must use https");
  }

  const port =
    (scheme === "https" && rawPort === "443") || (scheme === "http" && rawPort === "80")
      ? ""
      : rawPort;

  const hostOut = ipv6 ? `[${host}]` : host;
  const portOut = port.length > 0 ? `:${port}` : "";
  const pathOut = path === "/" ? "" : path;
  const out = `${scheme}://${hostOut}${portOut}${pathOut}`;
  if (out.length > MAX_RESOURCE_URI_LENGTH) {
    return err(`is longer than ${MAX_RESOURCE_URI_LENGTH} characters`);
  }
  return ok(out);
}

// ---------------------------------------------------------------------------
// Client-Managed Role Operators-Only Guard (flowcatalyst.md §2, admin.md §3a)
// ---------------------------------------------------------------------------

export interface ClientManagedGuardOptions {
  /** Concrete permissions belonging to operators-only admin sections or operations. */
  readonly operatorsOnlyPermissions?: readonly string[] | undefined;
  /** Optional application permission mapper (given full role names `[`${app}:${role}`]`, returns granted permissions). */
  readonly permissionMapper?: ((roles: readonly string[]) => readonly string[]) | undefined;
}

export function shortRoleName(application: string, roleName: string): string {
  const prefix = `${application}:`;
  return roleName.startsWith(prefix) ? roleName.slice(prefix.length) : roleName;
}

/**
 * Checks that no `clientManaged: true` role grants any operators-only admin permission,
 * either directly in `role.permissions` or via `permissionMapper`, using the platform's
 * wildcard permission matching rule.
 */
export function checkClientManagedRoleConflicts(
  application: string,
  roles: readonly RoleDef[],
  opts: ClientManagedGuardOptions = {},
): readonly string[] {
  const opsOnly = opts.operatorsOnlyPermissions ?? [];
  if (opsOnly.length === 0) return [];

  const problems: string[] = [];

  for (const role of roles) {
    if (!role.clientManaged) continue;
    const short = shortRoleName(application, role.name);
    const full = `${application}:${short}`;

    const sources: Array<{ readonly via: string; readonly held: readonly string[] }> = [
      { via: "the role's definition", held: role.permissions },
    ];
    if (opts.permissionMapper) {
      sources.push({
        via: "the application's permission mapping",
        held: opts.permissionMapper([full]),
      });
    }

    const reported = new Set<string>();
    for (const src of sources) {
      for (const perm of opsOnly) {
        if (reported.has(perm)) continue;
        let matchedBy: string | undefined;
        let exactMatch = false;
        for (const held of src.held) {
          if (permissionMatches(held, perm)) {
            if (held === perm) {
              exactMatch = true;
              matchedBy = held;
              break;
            }
            if (matchedBy === undefined) {
              matchedBy = held;
            }
          }
        }
        if (matchedBy !== undefined) {
          reported.add(perm);
          const note = !exactMatch ? ` (through '${matchedBy}')` : "";
          problems.push(
            `role '${full}' is client-managed (a client's own administrators may assign it) but ${src.via} grants the operators-only admin permission '${perm}'${note}; give the permission to a role that is not client-managed`,
          );
        }
      }
    }
  }

  return problems;
}

/**
 * Returns declared permission codes that are not granted by any role in the catalog.
 * Permissions reach the platform only inside roles; unused ones produce a WARN during sync.
 */
export function findUnusedPermissions(catalog: DefinitionsCatalog): readonly string[] {
  const perms = catalog.permissions ?? [];
  if (perms.length === 0) return [];
  const granted = new Set<string>();
  for (const role of catalog.roles ?? []) {
    for (const p of role.permissions) {
      granted.add(p.toLowerCase());
    }
  }
  const unused: string[] = [];
  for (const p of perms) {
    if (!granted.has(p.code.toLowerCase())) {
      unused.push(p.code);
    }
  }
  return unused;
}

// ---------------------------------------------------------------------------
// Catalog Validation (all 13 categories)
// ---------------------------------------------------------------------------

const SEGMENT_RE = /^[a-z0-9][a-z0-9_-]*$/;
const CODE_RE = /^[a-z][a-z0-9_-]*$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const LOWER_HYPHEN_RE = /^[a-z][a-z0-9-]*$/;
const FLAG_KEY_RE = /^[a-z][a-z0-9._-]{0,99}$/;
const FLAG_ENUM_VAL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const PUSH_SEG_RE = /^[0-9A-Za-z_.-]+$/;
const PUSH_PLACEHOLDER_RE = /^\{[a-z][A-Za-z0-9]*\}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const FLAG_LIFECYCLES: ReadonlySet<string> = new Set(["RELEASE", "EXPERIMENT", "KILL_SWITCH", "PERMANENT"] satisfies FlagLifecycle[]);
const FLAG_GOVERNANCES: ReadonlySet<string> = new Set(["OPERATORS_ONLY", "CLIENT_MANAGED"] satisfies FlagGovernance[]);

const MAX_MAIL_REPEAT_WINDOW_SECONDS = 24 * 60 * 60;
const MAX_FLAG_DESCRIPTION_CHARS = 500;
const MAX_METER_CODE_LEN = 255;
const MAX_METER_UNIT_LEN = 32;
const MAX_METER_NAME_CHARS = 100;
const MAX_METER_DESCRIPTION_CHARS = 1000;
const MAX_PUSH_PATTERN_LEN = 255;

export interface ValidateCatalogOptions extends ClientManagedGuardOptions {
  readonly subscriptionTargetBaseUrl?: string | null;
  readonly receiversPath?: string;
  readonly receiversEnabled?: boolean;
  readonly hasAnyScheduledJobHandler?: boolean;
  /** When `true`, rejects wildcard permissions inside roles (default `false` for compatibility). */
  readonly forbidRoleWildcards?: boolean | undefined;
}

export interface ValidatedScheduledJob extends ScheduledJobDef {
  readonly resolvedTargetUrl: string | null;
  readonly resolvedCrons: readonly string[];
}

export interface ValidatedCatalog {
  readonly application: string;
  readonly permissions: readonly PermissionDef[];
  readonly roles: readonly RoleDef[];
  readonly eventTypes: readonly EventTypeDef[];
  readonly mailTypes: readonly MailTypeDef[];
  readonly connections: readonly ConnectionDef[];
  readonly dispatchPools: readonly DispatchPoolDef[];
  readonly subscriptions: readonly SubscriptionDef[];
  readonly processes: readonly ProcessDef[];
  readonly scheduledJobs: readonly ValidatedScheduledJob[];
  readonly docs: readonly DocDef[];
  readonly push?: PushSyncDef;
  readonly flags: readonly FlagDef[];
  readonly meters: readonly MeterDef[];
  readonly resources: readonly ResourceDef[];
  readonly jobTypes: readonly JobType<unknown>[];
}

function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host.length > 0;
  } catch {
    return false;
  }
}

function resolveSubscriptionTarget(target: string, base: string): string {
  const trimmed = target.trim();
  if (trimmed.startsWith("/") && base.length > 0) {
    return `${base}${trimmed}`;
  }
  return trimmed;
}

/**
 * Validates every declared category in a `DefinitionsCatalog`, resolves subscription and
 * scheduled-job targets, canonicalizes resource URIs, checks push JWKS for private keys,
 * and enforces the operators-only guard on client-managed roles.
 */
export function validateDefinitionsCatalog(
  catalog: DefinitionsCatalog,
  opts: ValidateCatalogOptions = {},
): Result<ValidatedCatalog, readonly string[]> {
  const app = catalog.application;
  const problems: string[] = [];
  const base = opts.subscriptionTargetBaseUrl
    ? opts.subscriptionTargetBaseUrl.trim().replace(/\/+$/, "")
    : "";
  const seen = new Set<string>();

  const checkUnique = (kind: string, key: string): boolean => {
    const id = `${kind}/${key}`;
    if (seen.has(id)) {
      problems.push(`duplicate ${kind} '${key}'`);
      return false;
    }
    seen.add(id);
    return true;
  };

  const checkFourPart = (what: string, value: string, requireOwnApp: boolean): void => {
    const parts = value.split(":");
    if (parts.length !== 4 || !parts.every((p) => SEGMENT_RE.test(p))) {
      problems.push(
        `${what} '${value}' must be {application}:{domain}:{aggregate}:{action} matching ^[a-z0-9][a-z0-9_-]*$ in each segment`,
      );
    } else if (requireOwnApp && parts[0] !== app) {
      problems.push(`${what} '${value}' must start with application '${app}'`);
    }
  };

  /** 0 and absent are the platform's default. */
  const checkCount = (what: string, field: string, value: number | undefined): void => {
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) problems.push(`${what}: ${field} must be positive`);
  };

  // 1. Permissions (declared catalog entries)
  const permissions: PermissionDef[] = [];
  for (const p of catalog.permissions ?? []) {
    checkFourPart("permission", p.code, true);
    if (checkUnique("permission", p.code)) {
      permissions.push(p);
    }
  }

  // 2. Roles (including clientManaged & operators-only guard)
  const roles: RoleDef[] = [];
  for (const r of catalog.roles ?? []) {
    const short = shortRoleName(app, r.name);
    if (short.includes(":")) {
      problems.push(
        `role '${r.name}': role name must be '{role}' or '${app}:{role}'; the platform adds the application's prefix`,
      );
    } else if (!CODE_RE.test(short)) {
      problems.push(`role '${r.name}': role name must match ^[a-z][a-z0-9_-]*$`);
    }
    for (const perm of r.permissions) {
      if (opts.forbidRoleWildcards && perm.includes("*")) {
        problems.push(`role '${short}': permission '${perm}' must not contain wildcards`);
      } else if (!perm.includes("*")) {
        const parts = perm.split(":");
        if (parts.length < 3 || parts.length > 4 || !parts.every((seg) => SEGMENT_RE.test(seg))) {
          problems.push(`role '${short}': permission '${perm}' is malformed`);
        }
      }
    }
    if (checkUnique("role", short)) {
      roles.push({ ...r, name: short });
    }
  }

  // Operators-only check for client-managed roles
  const guardProblems = checkClientManagedRoleConflicts(app, roles, opts);
  for (const p of guardProblems) {
    problems.push(p);
  }

  // 3. Event types
  const eventTypes: EventTypeDef[] = [];
  for (const e of catalog.eventTypes ?? []) {
    checkFourPart("event type", e.code, true);
    if (e.name.trim().length === 0) {
      problems.push(`event type '${e.code}': name is blank`);
    }
    if (checkUnique("event type", e.code)) {
      eventTypes.push(e);
    }
  }

  // 3b. Job types the application sends (write-path contract section 7b)
  const jobTypes: JobType<unknown>[] = [];
  for (const t of catalog.jobTypes ?? []) {
    if (!isJobType(t)) {
      problems.push("job types: not a declared job type: declare it with jobType or parseJobType of @seroni/usecase");
      continue;
    }
    if (t.code.slice(0, t.code.indexOf(":")) !== app) {
      problems.push(`job type '${t.code}' must start with application '${app}': the platform creates a job only under the code of the application that sends it`);
    }
    if (checkUnique("job type", t.code)) jobTypes.push(t);
  }

  // 4. Mail types
  const mailTypes: MailTypeDef[] = [];
  for (const m of catalog.mailTypes ?? []) {
    const parts = m.code.split(":");
    if (parts.length !== 4 || !parts.every((p) => LOWER_HYPHEN_RE.test(p))) {
      problems.push(
        `mail type '${m.code}' must be {application}:{subdomain}:{aggregate}:{message} matching [a-z][a-z0-9-]*`,
      );
    } else if (parts[0] !== app) {
      problems.push(`mail type '${m.code}' must start with application '${app}'`);
    }
    if (m.name.trim().length === 0) {
      problems.push(`mail type '${m.code}': name is blank`);
    }
    const rw = m.repeatWindowSeconds ?? 0;
    if (!Number.isInteger(rw) || rw < 0 || rw > MAX_MAIL_REPEAT_WINDOW_SECONDS) {
      problems.push(
        `mail type '${m.code}': repeatWindowSeconds must be 0 to ${MAX_MAIL_REPEAT_WINDOW_SECONDS}`,
      );
    }
    if (checkUnique("mail type", m.code)) {
      mailTypes.push(m);
    }
  }

  // 5. Connections
  const connections: ConnectionDef[] = [];
  for (const c of catalog.connections ?? []) {
    if (!CODE_RE.test(c.code)) {
      problems.push(`connection '${c.code}' must match ^[a-z][a-z0-9_-]*$`);
    }
    if (c.name.trim().length === 0) {
      problems.push(`connection '${c.code}': name is blank`);
    }
    if (checkUnique("connection", c.code)) {
      connections.push(c);
    }
  }

  // 6. Dispatch pools
  const dispatchPools: DispatchPoolDef[] = [];
  for (const pool of catalog.dispatchPools ?? []) {
    if (!CODE_RE.test(pool.code)) {
      problems.push(`dispatch pool '${pool.code}' must match ^[a-z][a-z0-9_-]*$`);
    }
    if (pool.name.trim().length === 0) {
      problems.push(`dispatch pool '${pool.code}': name is blank`);
    }
    checkCount(`dispatch pool '${pool.code}'`, "rateLimit", pool.rateLimit);
    checkCount(`dispatch pool '${pool.code}'`, "concurrency", pool.concurrency);
    if (checkUnique("dispatch pool", pool.code)) {
      dispatchPools.push(pool);
    }
  }

  // 7. Subscriptions
  const subscriptions: SubscriptionDef[] = [];
  for (const s of catalog.subscriptions ?? []) {
    if (!CODE_RE.test(s.code)) {
      problems.push(`subscription '${s.code}' must match ^[a-z][a-z0-9_-]*$`);
    }
    if (s.name.trim().length === 0) {
      problems.push(`subscription '${s.code}': name is blank`);
    }
    if (s.eventTypes.length === 0) {
      problems.push(`subscription '${s.code}': a subscription needs at least one event type`);
    }
    for (const et of s.eventTypes) {
      checkFourPart(`event type of subscription '${s.code}'`, et, false);
    }
    if (s.sharedConnection && (!s.connectionCode || s.connectionCode.length === 0)) {
      problems.push(`subscription '${s.code}': sharedConnection needs a connection code`);
    }
    if (s.connectionCode && !CODE_RE.test(s.connectionCode)) {
      problems.push(`subscription '${s.code}': connectionCode '${s.connectionCode}' is invalid`);
    }
    const poolCode = s.dispatchPoolCode ?? s.dispatchPool;
    if (poolCode && !CODE_RE.test(poolCode)) {
      problems.push(`subscription '${s.code}': dispatchPoolCode '${poolCode}' is invalid`);
    }
    checkCount(`subscription '${s.code}'`, "maxRetries", s.maxRetries);
    checkCount(`subscription '${s.code}'`, "timeoutSeconds", s.timeoutSeconds);
    if (s.mode !== undefined && s.mode !== "IMMEDIATE" && s.mode !== "BLOCK_ON_ERROR") {
      problems.push(`subscription '${s.code}': mode must be IMMEDIATE or BLOCK_ON_ERROR`);
    }
    const target = s.target.trim();
    if (target.length === 0) {
      problems.push(`subscription '${s.code}': target is blank`);
    } else if (target.startsWith("/")) {
      if (base.length === 0) {
        problems.push(
          `subscription '${s.code}': target '${target}' is a path; set logres.subscription-target-base-url or use an absolute URL`,
        );
      }
    } else if (!isAbsoluteHttpUrl(target)) {
      problems.push(
        `subscription '${s.code}': target must be an absolute http(s) URL or a path starting with '/'`,
      );
    }
    if (checkUnique("subscription", s.code)) {
      subscriptions.push({
        ...s,
        target: resolveSubscriptionTarget(s.target, base),
      });
    }
  }

  // 8. Processes
  const processes: ProcessDef[] = [];
  for (const proc of catalog.processes ?? []) {
    const parts = proc.code.split(":");
    if (parts.length !== 3 || !parts.every((p) => SEGMENT_RE.test(p))) {
      problems.push(`process '${proc.code}' must be {application}:{subdomain}:{process}`);
    } else if (parts[0] !== app) {
      problems.push(`process '${proc.code}' must start with application '${app}'`);
    }
    if (proc.name.trim().length === 0) {
      problems.push(`process '${proc.code}': name is blank`);
    }
    if (checkUnique("process", proc.code)) {
      processes.push(proc);
    }
  }

  // 9. Scheduled jobs
  const scheduledJobs: ValidatedScheduledJob[] = [];
  for (const job of catalog.scheduledJobs ?? []) {
    if (!CODE_RE.test(job.code)) {
      problems.push(`scheduledJob '${job.code}': code must match ^[a-z][a-z0-9_-]*$`);
    }
    if (job.name === undefined || job.name.trim() === "") problems.push(`scheduledJob '${job.code}': name is blank`);
    const crons = job.crons ? [...job.crons] : job.cron ? [job.cron] : [];
    if (crons.length === 0) {
      problems.push(`scheduledJob '${job.code}': a scheduled job needs at least one cron expression`);
    }
    checkCount(`scheduledJob '${job.code}'`, "timeoutSeconds", job.timeoutSeconds);
    checkCount(`scheduledJob '${job.code}'`, "deliveryMaxAttempts", job.deliveryMaxAttempts);
    for (const c of crons) {
      if (c.trim().split(/\s+/).length !== 6) {
        problems.push(
          `scheduledJob '${job.code}': cron '${c}' must have 6 fields, seconds first (a 5-field cron never fires)`,
        );
      }
    }
    const targetRes = resolveScheduledJobTarget(job.targetUrl, {
      subscriptionTargetBaseUrl: opts.subscriptionTargetBaseUrl,
      receiversPath: opts.receiversPath,
      receiversEnabled: opts.receiversEnabled,
      hasAnyScheduledJobHandler: opts.hasAnyScheduledJobHandler ?? false,
    });
    if (!targetRes.ok) {
      problems.push(`scheduledJob '${job.code}': ${targetRes.error}`);
    } else if (checkUnique("scheduled job", job.code)) {
      scheduledJobs.push({
        ...job,
        resolvedTargetUrl: targetRes.value,
        resolvedCrons: crons,
      });
    }
  }

  // 10. Docs
  const docs: DocDef[] = [];
  for (const d of catalog.docs ?? []) {
    if (!SLUG_RE.test(d.slug)) {
      problems.push(`doc '${d.slug}': documentation slug must be kebab-case matching ^[a-z0-9][a-z0-9-]*$`);
    }
    if (d.content.trim().length === 0) {
      problems.push(`doc '${d.slug}': content is blank`);
    }
    if (checkUnique("documentation page", d.slug)) {
      docs.push(d);
    }
  }

  // 11. Push (rules + public JWKS without private key "d")
  let push: PushSyncDef | undefined;
  if (catalog.push !== undefined) {
    const rawKeys = (catalog.push.keys as Record<string, unknown>)["keys"];
    if (!Array.isArray(rawKeys)) {
      problems.push("push.keys: push JWKS must be a JSON object with a 'keys' array");
    } else {
      for (let i = 0; i < rawKeys.length; i++) {
        const entry = rawKeys[i];
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
          problems.push(`push.keys: push JWKS keys[${i}] must be a JSON object`);
          continue;
        }
        if ("d" in entry) {
          problems.push(
            `push.keys: push JWKS keys[${i}] contains private key material ('d'); only public keys may be synced`,
          );
        }
      }
    }
    for (const rule of catalog.push.rules) {
      const pat = rule.pattern;
      if (pat.length > MAX_PUSH_PATTERN_LEN) {
        problems.push(`push rule '${pat}': pattern is at most ${MAX_PUSH_PATTERN_LEN} characters`);
      } else {
        const parts = pat.split(":");
        if (parts.length < 2 || !LOWER_HYPHEN_RE.test(parts[0]!)) {
          problems.push(
            `push rule '${pat}': pattern must be {application}:{segment}(:{segment})* with a literal application`,
          );
        } else if (parts[0] !== app) {
          problems.push(`push rule '${pat}': pattern must start with application '${app}'`);
        } else if (!parts.slice(1).every((s) => PUSH_SEG_RE.test(s) || PUSH_PLACEHOLDER_RE.test(s))) {
          problems.push(
            `push rule '${pat}': pattern segment must match [0-9A-Za-z_.-]+ or {name}`,
          );
        } else if (rule.public) {
          if (rule.requires && rule.requires.length > 0) {
            problems.push(`push rule '${pat}': a public push rule must not require permissions`);
          }
        } else if (
          (!rule.requires || rule.requires.length === 0) &&
          !parts.slice(1).includes("{principal}")
        ) {
          problems.push(
            `push rule '${pat}': a protected push rule needs a {principal} placeholder or at least one required permission`,
          );
        }
      }
      checkUnique("push rule", pat);
    }
    push = catalog.push;
  }

  // 12. Feature flags
  const flags: FlagDef[] = [];
  for (const f of catalog.flags ?? []) {
    if (!FLAG_KEY_RE.test(f.key)) {
      problems.push(`flag '${f.key}': feature flag key must match ^[a-z][a-z0-9._-]{0,99}$`);
    }
    if (f.description && Array.from(f.description).length > MAX_FLAG_DESCRIPTION_CHARS) {
      problems.push(
        `flag '${f.key}': description is at most ${MAX_FLAG_DESCRIPTION_CHARS} characters`,
      );
    }
    if (f.reviewAfter && !ISO_DATE_RE.test(f.reviewAfter)) {
      problems.push(`flag '${f.key}': reviewAfter must be YYYY-MM-DD`);
    }
    if (f.lifecycle !== undefined && !FLAG_LIFECYCLES.has(f.lifecycle)) {
      problems.push(`flag '${f.key}': invalid lifecycle '${f.lifecycle}'`);
    }
    if (f.governance !== undefined && !FLAG_GOVERNANCES.has(f.governance)) {
      problems.push(`flag '${f.key}': invalid governance '${f.governance}'`);
    }
    if (f.valueType === "BOOL") {
      if (typeof f.defaultValue !== "boolean") {
        problems.push(`flag '${f.key}': BOOL feature flag defaultValue must be a boolean`);
      }
      if (f.allowedValues && f.allowedValues.length > 0) {
        problems.push(`flag '${f.key}': BOOL feature flag must not declare allowedValues`);
      }
    } else {
      const allowed = f.allowedValues ?? [];
      if (allowed.length === 0) {
        problems.push(`flag '${f.key}': ENUM feature flag must declare at least one allowed value`);
      } else {
        const uniqVals = new Set<string>();
        for (const v of allowed) {
          if (!FLAG_ENUM_VAL_RE.test(v)) {
            problems.push(
              `flag '${f.key}': ENUM feature flag allowed value '${v}' must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`,
            );
          }
          if (uniqVals.has(v)) {
            problems.push(`flag '${f.key}': ENUM feature flag allowed value '${v}' is duplicated`);
          }
          uniqVals.add(v);
        }
        if (typeof f.defaultValue !== "string" || !allowed.includes(f.defaultValue)) {
          problems.push(`flag '${f.key}': ENUM feature flag defaultValue must be one of allowedValues`);
        }
      }
    }
    if (checkUnique("feature flag", f.key)) {
      flags.push(f);
    }
  }

  // 13. Meters
  const meters: MeterDef[] = [];
  for (const m of catalog.meters ?? []) {
    const parts = m.code.split(":");
    if (
      m.code.length > MAX_METER_CODE_LEN ||
      parts.length !== 4 ||
      !parts.every((p) => LOWER_HYPHEN_RE.test(p))
    ) {
      problems.push(
        `meter '${m.code}': must be {application}:{subdomain}:{aggregate}:{meter}, each segment [a-z][a-z0-9-]*, at most ${MAX_METER_CODE_LEN} characters`,
      );
    } else if (parts[0] !== app) {
      problems.push(`meter '${m.code}': must start with application '${app}'`);
    }
    if (m.unit.length > MAX_METER_UNIT_LEN || !LOWER_HYPHEN_RE.test(m.unit)) {
      problems.push(`meter '${m.code}': unit '${m.unit}' must match [a-z][a-z0-9-]{0,31}`);
    }
    const nameLen = Array.from(m.name).length;
    if (m.name.trim().length === 0 || nameLen > MAX_METER_NAME_CHARS) {
      problems.push(`meter '${m.code}': name must be 1 to ${MAX_METER_NAME_CHARS} characters`);
    }
    if (Array.from(m.description).length > MAX_METER_DESCRIPTION_CHARS) {
      problems.push(
        `meter '${m.code}': description is at most ${MAX_METER_DESCRIPTION_CHARS} characters`,
      );
    }
    if (checkUnique("meter", m.code)) {
      meters.push(m);
    }
  }

  // 14. Protected resources (RFC 8707 canonicalization)
  const resources: ResourceDef[] = [];
  for (const r of catalog.resources ?? []) {
    if (r.name.trim().length === 0) {
      problems.push(`resource '${r.uri}': name is blank`);
    }
    const canon = canonicalResourceUri(r.uri);
    if (!canon.ok) {
      problems.push(`resource '${r.uri}': protected resource URI ${canon.error}`);
    } else if (checkUnique("protected resource", canon.value)) {
      resources.push({ uri: canon.value, name: r.name });
    }
  }

  if (problems.length > 0) {
    return err(problems);
  }

  return ok({
    application: app,
    permissions,
    roles,
    eventTypes,
    mailTypes,
    connections,
    dispatchPools,
    subscriptions,
    processes,
    scheduledJobs,
    docs,
    ...(push !== undefined ? { push } : {}),
    flags,
    meters,
    resources,
    jobTypes,
  });
}

// ---------------------------------------------------------------------------
// Wire Request Body Serialization (all 13 categories, matching Go/Rust SDKs)
// ---------------------------------------------------------------------------

export function declaredCategoryCodes(
  catalog: ValidatedCatalog,
  category: SyncCategory,
): readonly string[] {
  switch (category) {
    case "roles":
      return catalog.roles.map((r) => r.name);
    case "eventTypes":
      return catalog.eventTypes.map((e) => e.code);
    case "mailTypes":
      return catalog.mailTypes.map((m) => m.code);
    case "connections":
      return catalog.connections.map((c) => c.code);
    case "dispatchPools":
      return catalog.dispatchPools.map((p) => p.code);
    case "subscriptions":
      return catalog.subscriptions.map((s) => s.code);
    case "processes":
      return catalog.processes.map((p) => p.code);
    case "scheduledJobs":
      return catalog.scheduledJobs.map((j) => j.code);
    case "docs":
      return catalog.docs.map((d) => d.slug);
    case "push":
      return catalog.push ? catalog.push.rules.map((r) => r.pattern) : [];
    case "flags":
      return catalog.flags.map((f) => f.key);
    case "meters":
      return catalog.meters.map((m) => m.code);
    case "resources":
      return catalog.resources.map((r) => r.uri);
  }
}

export function buildSyncBody(catalog: ValidatedCatalog, category: SyncCategory): unknown {
  switch (category) {
    case "roles":
      return {
        roles: catalog.roles.map((r) => {
          const item: Record<string, unknown> = { name: r.name };
          if (r.displayName && r.displayName.length > 0) item["displayName"] = r.displayName;
          if (r.description && r.description.length > 0) item["description"] = r.description;
          if (r.permissions.length > 0) item["permissions"] = [...r.permissions];
          // Per flowcatalyst.md §2: send clientManaged: true only when marked; omit otherwise.
          if (r.clientManaged === true) item["clientManaged"] = true;
          return item;
        }),
      };
    case "eventTypes":
      return {
        eventTypes: catalog.eventTypes.map((e) => {
          const item: Record<string, unknown> = { code: e.code, name: e.name };
          if (e.description && e.description.length > 0) item["description"] = e.description;
          return item;
        }),
      };
    case "mailTypes":
      return {
        mailTypes: catalog.mailTypes.map((m) => {
          const item: Record<string, unknown> = {
            code: m.code,
            name: m.name,
            repeatWindowSeconds: m.repeatWindowSeconds ?? 0,
          };
          if (m.description && m.description.length > 0) item["description"] = m.description;
          return item;
        }),
      };
    case "connections":
      return {
        connections: catalog.connections.map((c) => {
          const item: Record<string, unknown> = { code: c.code, name: c.name };
          if (c.description && c.description.length > 0) item["description"] = c.description;
          return item;
        }),
      };
    case "dispatchPools":
      return {
        pools: catalog.dispatchPools.map((p) => {
          const item: Record<string, unknown> = { code: p.code, name: p.name };
          if (p.description && p.description.length > 0) item["description"] = p.description;
          if (p.concurrency !== undefined && p.concurrency > 0) item["concurrency"] = p.concurrency;
          if (p.rateLimit !== undefined && p.rateLimit > 0) item["rateLimit"] = p.rateLimit;
          return item;
        }),
      };
    case "subscriptions":
      return {
        subscriptions: catalog.subscriptions.map((s) => {
          const item: Record<string, unknown> = {
            code: s.code,
            name: s.name,
            target: s.target,
            eventTypes: s.eventTypes.map((code) => ({ eventTypeCode: code })),
          };
          if (s.description && s.description.length > 0) item["description"] = s.description;
          if (s.connectionCode && s.connectionCode.length > 0) item["connectionCode"] = s.connectionCode;
          if (s.sharedConnection === true) item["sharedConnection"] = true;
          const poolCode = s.dispatchPoolCode ?? s.dispatchPool;
          if (poolCode && poolCode.length > 0) item["dispatchPoolCode"] = poolCode;
          if (s.mode) item["mode"] = s.mode;
          if (s.maxRetries !== undefined && s.maxRetries > 0) item["maxRetries"] = s.maxRetries;
          if (s.timeoutSeconds !== undefined && s.timeoutSeconds > 0) {
            item["timeoutSeconds"] = s.timeoutSeconds;
          }
          if (s.dataOnly === true) item["dataOnly"] = true;
          return item;
        }),
      };
    case "processes":
      return {
        processes: catalog.processes.map((p) => {
          const item: Record<string, unknown> = { code: p.code, name: p.name };
          if (p.description && p.description.length > 0) item["description"] = p.description;
          if (p.body && p.body.length > 0) item["body"] = p.body;
          if (p.diagramType && p.diagramType.length > 0) item["diagramType"] = p.diagramType;
          if (p.tags && p.tags.length > 0) item["tags"] = [...p.tags];
          return item;
        }),
      };
    case "scheduledJobs":
      return {
        jobs: catalog.scheduledJobs.map((j) => {
          const item: Record<string, unknown> = { code: j.code, name: j.name };
          if (j.description && j.description.length > 0) item["description"] = j.description;
          item["crons"] = [...j.resolvedCrons];
          if (j.timezone && j.timezone.length > 0) item["timezone"] = j.timezone;
          if (j.payload !== undefined) item["payload"] = j.payload;
          if (j.concurrent === true) item["concurrent"] = true;
          if (j.tracksCompletion === true) item["tracksCompletion"] = true;
          if (j.timeoutSeconds !== undefined && j.timeoutSeconds > 0) {
            item["timeoutSeconds"] = j.timeoutSeconds;
          }
          if (j.deliveryMaxAttempts !== undefined && j.deliveryMaxAttempts > 0) {
            item["deliveryMaxAttempts"] = j.deliveryMaxAttempts;
          }
          if (j.resolvedTargetUrl && j.resolvedTargetUrl.length > 0) {
            item["targetUrl"] = j.resolvedTargetUrl;
          }
          return item;
        }),
      };
    case "docs":
      return {
        docs: catalog.docs.map((d) => {
          const item: Record<string, unknown> = { slug: d.slug, content: d.content };
          if (d.title && d.title.length > 0) item["title"] = d.title;
          return item;
        }),
      };
    case "push":
      return {
        rules: (catalog.push?.rules ?? []).map((r) => {
          const item: Record<string, unknown> = { pattern: r.pattern };
          if (r.requires && r.requires.length > 0) item["requires"] = [...r.requires];
          if (r.public === true) item["public"] = true;
          return item;
        }),
        keys: catalog.push?.keys ?? { keys: [] },
      };
    case "flags":
      return {
        flags: catalog.flags.map((f) => {
          const item: Record<string, unknown> = {
            key: f.key,
            valueType: f.valueType,
            defaultValue: f.defaultValue,
          };
          if (f.allowedValues && f.allowedValues.length > 0) {
            item["allowedValues"] = [...f.allowedValues];
          }
          if (f.description && f.description.length > 0) item["description"] = f.description;
          if (f.lifecycle) item["lifecycle"] = f.lifecycle;
          if (f.governance) item["governance"] = f.governance;
          if (f.exposeToClient === true) item["exposeToClient"] = true;
          if (f.reviewAfter && f.reviewAfter.length > 0) item["reviewAfter"] = f.reviewAfter;
          return item;
        }),
      };
    case "meters":
      return {
        meters: catalog.meters.map((m) => ({
          code: m.code,
          name: m.name,
          description: m.description,
          unit: m.unit,
        })),
      };
    case "resources":
      return {
        resources: catalog.resources.map((r) => ({
          uri: r.uri,
          name: r.name,
        })),
      };
  }
}

/** Explains platform MCP resource refusal codes (`RESOURCE_TAKEN`, `RESOURCE_RESERVED`, `RESOURCE_URI_INVALID`). */
export function explainResourceRefusal(uris: readonly string[], pe: PlatformError): string {
  const uri = uris.join(", ");
  const said = pe.serverMessage.length > 0 ? ` (the platform says: ${pe.serverMessage})` : "";
  switch (pe.code) {
    case "RESOURCE_TAKEN":
      return `the platform refused the MCP endpoint ${uri} as a resource: RESOURCE_TAKEN, another application holds it${said}. Set mcp.public-url to this application's own address, or have an operator resolve it; until then agents cannot get a token for the endpoint`;
    case "RESOURCE_RESERVED":
      return `the platform refused the MCP endpoint ${uri} as a resource: RESOURCE_RESERVED, it is on the platform's own origin${said}. Serve the endpoint at this application's own address (mcp.public-url)`;
    case "RESOURCE_URI_INVALID":
      return `the platform refused the MCP endpoint ${uri} as a resource: RESOURCE_URI_INVALID${said}`;
    default:
      return pe.serverMessage.length > 0 ? `${pe.message}${said}` : pe.message;
  }
}
