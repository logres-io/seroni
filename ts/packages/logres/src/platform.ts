import {
  err,
  ok,
  parseRfc3339,
  systemClock,
  type CheckResult,
  type Clock,
  type HealthCheckFn,
  type Result,
} from "@seroni/core";
import type { Db } from "@seroni/db";
import type { ServiceClient } from "@seroni/httpclient";
import type { ScheduledJobCompletionReporter } from "./receivers.ts";

// ---------------------------------------------------------------------------
// Platform Definitions Catalog & Scheduled Job Target Resolution
// ---------------------------------------------------------------------------

export interface EventTypeDef {
  readonly code: string;
  readonly name: string;
  readonly description?: string;
}

export interface RoleDef {
  readonly name: string;
  readonly displayName: string;
  readonly permissions: readonly string[];
}

export interface DispatchPoolDef {
  readonly code: string;
  readonly name: string;
  readonly rateLimit?: number;
  readonly concurrency?: number;
}

export interface SubscriptionDef {
  readonly code: string;
  readonly name: string;
  readonly eventTypes: readonly string[];
  readonly target: string;
  readonly dispatchPool?: string;
}

export interface ScheduledJobDef {
  readonly code: string;
  readonly name?: string;
  readonly cron?: string;
  readonly targetUrl?: string | null;
}

export interface DefinitionsCatalog {
  readonly application: string;
  readonly eventTypes?: readonly EventTypeDef[];
  readonly roles?: readonly RoleDef[];
  readonly dispatchPools?: readonly DispatchPoolDef[];
  readonly subscriptions?: readonly SubscriptionDef[];
  readonly scheduledJobs?: readonly ScheduledJobDef[];
}

export interface ScheduledJobTargetOptions {
  readonly subscriptionTargetBaseUrl?: string | null;
  readonly receiversPath?: string;
  readonly receiversEnabled?: boolean;
  readonly hasAnyScheduledJobHandler: boolean;
}

/**
 * Resolves the `targetUrl` for a scheduled job definition per `docs/contracts/flowcatalyst.md` §4c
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
        `targetUrl '${trimmed}' is a path; set flowcatalyst.subscription-target-base-url`,
      );
    }
    return ok(`${base}${trimmed}`);
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return ok(trimmed);
    }
  } catch {
    // fall through to refusal
  }

  return err("targetUrl must be an absolute http(s) URL or a path starting with '/'");
}

// ---------------------------------------------------------------------------
// PlatformClient & DefinitionSync (APPLY | DRY_RUN)
// ---------------------------------------------------------------------------

export type SyncMode = "APPLY" | "DRY_RUN";

export interface SyncCategoryOutcome {
  readonly category: "roles" | "eventTypes" | "dispatchPools" | "subscriptions" | "scheduledJobs";
  readonly status: "SYNCED" | "WOULD_SYNC" | "FAILED" | "SKIPPED";
  readonly codes: readonly string[];
  readonly error?: string;
}

export interface SyncReport {
  readonly mode: SyncMode;
  readonly ok: boolean;
  readonly categories: readonly SyncCategoryOutcome[];
}

export interface PlatformClientOptions {
  readonly application: string;
  readonly httpClient: ServiceClient;
  readonly subscriptionTargetBaseUrl?: string | null;
  readonly receiversPath?: string;
  readonly receiversEnabled?: boolean;
}

export class PlatformClient implements ScheduledJobCompletionReporter {
  readonly application: string;
  readonly #http: ServiceClient;
  readonly #subscriptionTargetBaseUrl: string | null;
  readonly #receiversPath: string;
  readonly #receiversEnabled: boolean;

  constructor(opts: PlatformClientOptions) {
    this.application = opts.application;
    this.#http = opts.httpClient;
    this.#subscriptionTargetBaseUrl = opts.subscriptionTargetBaseUrl ?? null;
    this.#receiversPath = opts.receiversPath ?? "/fc";
    this.#receiversEnabled = opts.receiversEnabled ?? true;
  }

  async complete(
    instanceId: string,
    payload: { readonly status: "SUCCESS" | "FAILURE"; readonly result?: unknown },
  ): Promise<Result<void, string>> {
    const res = await this.#http.post("/api/scheduled-jobs/instances/{id}/complete", {
      pathParams: { id: instanceId },
      json: payload,
    });
    if (!res.ok) return err(res.error.message);
    if (res.value.status >= 200 && res.value.status < 300) {
      return ok(undefined);
    }
    return err(`platform completion returned HTTP ${res.value.status}`);
  }

  async sync(
    catalog: DefinitionsCatalog,
    opts?: {
      readonly mode?: SyncMode;
      readonly hasAnyScheduledJobHandler?: boolean;
    },
  ): Promise<Result<SyncReport, readonly string[]>> {
    const mode = opts?.mode ?? "APPLY";
    const hasAnyJobHandler = opts?.hasAnyScheduledJobHandler ?? false;

    // Validate and resolve scheduled job targets first
    const problems: string[] = [];
    const resolvedJobs: Array<ScheduledJobDef & { readonly resolvedTargetUrl: string | null }> = [];
    for (const job of catalog.scheduledJobs ?? []) {
      const targetRes = resolveScheduledJobTarget(job.targetUrl, {
        subscriptionTargetBaseUrl: this.#subscriptionTargetBaseUrl,
        receiversPath: this.#receiversPath,
        receiversEnabled: this.#receiversEnabled,
        hasAnyScheduledJobHandler: hasAnyJobHandler,
      });
      if (!targetRes.ok) {
        problems.push(`scheduledJob '${job.code}': ${targetRes.error}`);
      } else {
        resolvedJobs.push({ ...job, resolvedTargetUrl: targetRes.value });
      }
    }

    if (problems.length > 0) {
      return err(problems);
    }

    const categories: SyncCategoryOutcome[] = [];
    const syncOne = async (
      category: SyncCategoryOutcome["category"],
      path: string,
      codes: readonly string[],
      payload: unknown,
    ): Promise<void> => {
      if (codes.length === 0) {
        categories.push({ category, status: "SKIPPED", codes: [] });
        return;
      }
      if (mode === "DRY_RUN") {
        categories.push({ category, status: "WOULD_SYNC", codes });
        return;
      }
      const res = await this.#http.post(path, { json: payload });
      if (!res.ok) {
        categories.push({ category, status: "FAILED", codes, error: res.error.message });
        return;
      }
      if (res.value.status < 200 || res.value.status >= 300) {
        categories.push({
          category,
          status: "FAILED",
          codes,
          error: `HTTP ${res.value.status}`,
        });
        return;
      }
      categories.push({ category, status: "SYNCED", codes });
    };

    // Sync order per flowcatalyst.md §4a: roles -> eventTypes -> dispatchPools -> subscriptions -> scheduledJobs
    const roles = catalog.roles ?? [];
    await syncOne(
      "roles",
      `/api/applications/${encodeURIComponent(this.application)}/roles/sync`,
      roles.map((r) => r.name),
      { roles },
    );

    const eventTypes = catalog.eventTypes ?? [];
    await syncOne(
      "eventTypes",
      `/api/applications/${encodeURIComponent(this.application)}/event-types/sync`,
      eventTypes.map((e) => e.code),
      { eventTypes },
    );

    const dispatchPools = catalog.dispatchPools ?? [];
    await syncOne(
      "dispatchPools",
      `/api/applications/${encodeURIComponent(this.application)}/dispatch-pools/sync`,
      dispatchPools.map((p) => p.code),
      { dispatchPools },
    );

    const subscriptions = catalog.subscriptions ?? [];
    await syncOne(
      "subscriptions",
      `/api/applications/${encodeURIComponent(this.application)}/subscriptions/sync`,
      subscriptions.map((s) => s.code),
      { subscriptions },
    );

    await syncOne(
      "scheduledJobs",
      `/api/applications/${encodeURIComponent(this.application)}/scheduled-jobs/sync`,
      resolvedJobs.map((j) => j.code),
      {
        scheduledJobs: resolvedJobs.map((j) => ({
          code: j.code,
          ...(j.name ? { name: j.name } : {}),
          ...(j.cron ? { cron: j.cron } : {}),
          ...(j.resolvedTargetUrl ? { targetUrl: j.resolvedTargetUrl } : {}),
        })),
      },
    );

    const allOk = categories.every((c) => c.status !== "FAILED");
    return ok({ mode, ok: allOk, categories });
  }
}

// ---------------------------------------------------------------------------
// Outbox Backlog Health Check (informational, flowcatalyst.md §4a slice 3)
// ---------------------------------------------------------------------------

export interface OutboxHealthOptions {
  /** Age threshold in milliseconds above which backlog is reported down (must be > 0; default 5m). */
  readonly staleAfterMs?: number;
  readonly clock?: Clock;
}

/**
 * Informational health check inspecting the oldest undelivered row (`status IN (0, 9)`)
 * in `outbox_messages`. Reports `down` strictly when age > `staleAfterMs`.
 */
export function createOutboxHealthCheck(db: Db, opts: OutboxHealthOptions = {}): HealthCheckFn {
  const staleAfterMs = opts.staleAfterMs ?? 5 * 60_000;
  if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0) {
    throw new RangeError("flowcatalyst.outbox.stale-after must be positive");
  }
  const clock = opts.clock ?? systemClock();

  return async (): Promise<CheckResult> => {
    const res = await db.query(
      `SELECT LEAST(
         (SELECT min(created_at) FROM outbox_messages WHERE status = 0),
         (SELECT min(created_at) FROM outbox_messages WHERE status = 9)
       ) AS oldest`,
    );
    if (!res.ok) {
      return { status: "down", reason: res.error.message };
    }
    const oldest = res.value.rows[0]?.["oldest"];
    if (oldest === null || oldest === undefined) {
      return { status: "up" };
    }

    let oldestMs: number;
    if (oldest instanceof Date) {
      oldestMs = oldest.getTime();
    } else if (typeof oldest === "string") {
      // Postgres timestamptz text may have space between date & time (e.g. "2026-10-09 12:00:00+00")
      const normalized = oldest.includes("T") ? oldest : oldest.replace(" ", "T").replace(/\+00$/, "Z");
      const parsed = parseRfc3339(normalized);
      oldestMs = parsed.ok ? Number(parsed.value) : Date.parse(oldest);
    } else {
      return { status: "up" };
    }

    const ageMs = Number(clock.now()) - oldestMs;
    if (ageMs > staleAfterMs) {
      return { status: "down", reason: `outbox oldest undelivered message age ${Math.round(ageMs / 1000)}s exceeds ${Math.round(staleAfterMs / 1000)}s` };
    }
    return { status: "up" };
  };
}
