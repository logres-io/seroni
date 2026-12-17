import {
  ClientId,
  clientTurn,
  createContext,
  err,
  serviceError,
  spanErrorType,
  type Context,
  type Logger,
  type Result,
  type ServiceError,
} from "@seroni/core";
import {
  isResourceResolver,
  problem,
  type ContextResolver,
  type HttpMiddleware,
  type HttpRequestState,
  type ResourceResolver,
  type Route,
} from "@seroni/http";
import { ClientStates, type ClientState } from "./state.ts";

/** HTTP/dispatch refusal code when a client is in `ONBOARDING` (`503`, `Retry-After: 5`). */
export const CODE_NOT_READY = "CLIENT_NOT_READY";
/** HTTP/dispatch refusal code when a client is `SUSPENDED` or `OFFBOARDING` (`403`). */
export const CODE_SUSPENDED = "CLIENT_SUSPENDED";
/** HTTP/dispatch refusal code when a client is `PURGING` or `PURGED` (`403`). */
export const CODE_CLOSED = "CLIENT_CLOSED";
/** HTTP/dispatch refusal code when a client has no registry row (`403`). */
export const CODE_NOT_SERVED = "CLIENT_NOT_SERVED";

/** `Retry-After` duration for `503 CLIENT_NOT_READY` (5 seconds). */
export const NOT_READY_RETRY_SECONDS = 5;
/** Dispatch defer delay for a client in `ONBOARDING` (30 seconds). */
export const ONBOARDING_DEFER_SECONDS = 30;
export const ONBOARDING_DEFER_MS = ONBOARDING_DEFER_SECONDS * 1000;
/** Dispatch defer delay for an unknown client when the platform could not be asked (1 minute). */
export const UNKNOWN_DEFER_SECONDS = 60;
export const UNKNOWN_DEFER_MS = UNKNOWN_DEFER_SECONDS * 1000;

/** Pure HTTP gate refusal returned by {@link httpVerdict} (`docs/contracts/tenant-lifecycle.md` §8). */
export interface HttpRefusal {
  /** HTTP status code (`403` or `503`). */
  readonly status: number;
  /** Stable error code (`CLIENT_NOT_READY`, `CLIENT_SUSPENDED`, `CLIENT_CLOSED`, `CLIENT_NOT_SERVED`). */
  readonly code: string;
  /** Caller-safe message (never names a platform suspension reason). */
  readonly message: string;
  /** Optional `Retry-After` delay in seconds (`5` for `CLIENT_NOT_READY`). */
  readonly retryAfterSeconds?: number;
}

export const HttpRefusals = {
  notReady(): HttpRefusal {
    return {
      status: 503,
      code: CODE_NOT_READY,
      message: "This client is being set up. Try again shortly.",
      retryAfterSeconds: NOT_READY_RETRY_SECONDS,
    };
  },
  suspended(): HttpRefusal {
    return {
      status: 403,
      code: CODE_SUSPENDED,
      message: "This client is not available.",
    };
  },
  closed(): HttpRefusal {
    return {
      status: 403,
      code: CODE_CLOSED,
      message: "This client is closed.",
    };
  },
  notServed(): HttpRefusal {
    return {
      status: 403,
      code: CODE_NOT_SERVED,
      message: "This application does not serve this client.",
    };
  },
} as const;

export function httpRefusalToServiceError(refusal: HttpRefusal): ServiceError {
  return serviceError(
    refusal.status,
    refusal.code,
    refusal.message,
    refusal.retryAfterSeconds !== undefined
      ? { retryAfterSeconds: String(Math.max(1, Math.trunc(refusal.retryAfterSeconds))) }
      : {},
  );
}

export function httpRefusalToResponse(refusal: HttpRefusal): Response {
  const errObj = serviceError(refusal.status, refusal.code, refusal.message);
  if (refusal.retryAfterSeconds !== undefined) {
    return problem(errObj, {
      "Retry-After": String(Math.max(1, Math.trunc(refusal.retryAfterSeconds))),
    });
  }
  return problem(errObj);
}

/**
 * Evaluates the HTTP gate for a client that has a registry row (`conformance/client-lifecycle/gate.json`).
 * Returns `null` when the request is served, or an {@link HttpRefusal} when refused.
 */
export function httpVerdict(
  state: ClientState,
  operator: boolean,
  openToHeld: boolean,
): HttpRefusal | null {
  switch (state) {
    case ClientStates.ACTIVE:
      return null;
    case ClientStates.ONBOARDING:
      return HttpRefusals.notReady();
    case ClientStates.SUSPENDED:
    case ClientStates.OFFBOARDING:
      return operator || openToHeld ? null : HttpRefusals.suspended();
    case ClientStates.PURGING:
    case ClientStates.PURGED:
      return HttpRefusals.closed();
  }
}

/** Dispatch delivery admission decision (`docs/contracts/tenant-lifecycle.md` §8). */
export type Admission =
  | { readonly kind: "admit" }
  | { readonly kind: "hold"; readonly delayMs: number }
  | { readonly kind: "drop" }
  | { readonly kind: "refuse"; readonly reason: string };

export const Admissions = {
  admit(): Admission {
    return { kind: "admit" };
  },
  hold(delayMs: number): Admission {
    return { kind: "hold", delayMs };
  },
  drop(): Admission {
    return { kind: "drop" };
  },
  refuse(reason: string): Admission {
    return { kind: "refuse", reason };
  },
} as const;

/**
 * Evaluates the dispatch gate for a client that has a registry row (`conformance/client-lifecycle/gate.json`).
 */
export function dispatchVerdict(
  state: ClientState,
  suspendedDeferMs: number,
): { readonly admission: Admission; readonly code: string | null } {
  switch (state) {
    case ClientStates.ACTIVE:
      return { admission: Admissions.admit(), code: null };
    case ClientStates.ONBOARDING:
      return { admission: Admissions.hold(ONBOARDING_DEFER_MS), code: CODE_NOT_READY };
    case ClientStates.SUSPENDED:
    case ClientStates.OFFBOARDING:
      return { admission: Admissions.hold(suspendedDeferMs), code: CODE_SUSPENDED };
    case ClientStates.PURGING:
    case ClientStates.PURGED:
      return { admission: Admissions.drop(), code: CODE_CLOSED };
  }
}

// ---------------------------------------------------------------------------
// Operator tier & Context client scoping helpers
// ---------------------------------------------------------------------------

const OPERATOR_TIER_SYM = Symbol.for("seroni.context.operatorTier");

export type OperatorContext = Context & {
  readonly tier?: "ANCHOR" | "PARTNER" | "CLIENT";
};

/** Marks a `Context` as carrying platform operator (`ANCHOR`) tier. */
export function withOperatorTier(ctx: Context): OperatorContext {
  const copy: Record<string | symbol, unknown> = { ...ctx, tier: "ANCHOR" };
  copy[OPERATOR_TIER_SYM] = true;
  return Object.freeze(copy) as unknown as OperatorContext;
}

/**
 * Reports whether `ctx` represents a platform operator (tier `ANCHOR`),
 * supporting both `{ tier: "ANCHOR" }` on `ctx` or `ctx.principal` and {@link withOperatorTier}.
 */
export function isPlatformOperator(ctx: Context): boolean {
  const anyCtx = ctx as Record<string | symbol, unknown>;
  if (anyCtx[OPERATOR_TIER_SYM] === true) return true;
  if (anyCtx["tier"] === "ANCHOR") return true;
  if (ctx.principal !== undefined) {
    const anyPrincipal = ctx.principal as Record<string, unknown>;
    if (anyPrincipal["tier"] === "ANCHOR") return true;
  }
  return false;
}

/** Returns a copy of `ctx` scoped to `client`; everything else, the actor and the tier too, stays. */
export function forClient(ctx: Context, client: ClientId): Context {
  const next = createContext({
    client,
    correlation: ctx.correlation,
    ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
    ...(ctx.actor !== undefined ? { actor: ctx.actor } : {}),
    ...(ctx.tier !== undefined ? { tier: ctx.tier } : {}),
    ...(ctx.application !== undefined ? { application: ctx.application } : {}),
    ...(ctx.causation !== undefined ? { causation: ctx.causation } : {}),
    ...(ctx.execution !== undefined ? { execution: ctx.execution } : {}),
  });
  return isPlatformOperator(ctx) ? withOperatorTier(next) : next;
}

// ---------------------------------------------------------------------------
// Route open-to-held-clients marker & HTTP gate middleware / resolver seam
// ---------------------------------------------------------------------------

/**
 * `route` open to clients in `SUSPENDED` or `OFFBOARDING` states (contract §8 & §9.2), as its option
 * `openToHeldClients: true` makes it. Export routes are.
 */
export function openToHeldClients(r: Route): Route {
  return { ...r, openToHeldClients: true };
}

/** Reports whether `r` is open to held clients. */
export function isRouteOpenToHeldClients(r: Route): boolean {
  return r.openToHeldClients === true;
}

/** Minimal interface implemented by `ClientRegistry` for HTTP gate integration. */
export interface ClientGateChecker {
  check(ctx: Context, openToHeld?: boolean): Promise<Result<void, HttpRefusal>>;
}

export interface ClientGateMiddlewareOptions {
  /**
   * Whether the current request is open to held (`SUSPENDED` / `OFFBOARDING`) clients.
   * May be a static boolean or a predicate over `HttpRequestState`; the matched route's
   * `openToHeldClients` when absent.
   */
  readonly openToHeld?: boolean | ((state: HttpRequestState) => boolean);
}

/**
 * Creates an `@seroni/http` middleware that enforces the client lifecycle gate after context
 * resolution. Place on route-level middleware (or `scope({ middleware: [...] })`) so it runs
 * after `ContextResolver` populates `state.context`.
 */
export function clientGateMiddleware(
  gate: ClientGateChecker,
  opts: ClientGateMiddlewareOptions = {},
): HttpMiddleware {
  return async (state, next) => {
    const ctx = state.context;
    if (!ctx || ClientId.isPlatform(ctx.client)) {
      return next(state);
    }
    const open =
      typeof opts.openToHeld === "function"
        ? opts.openToHeld(state)
        : (opts.openToHeld ?? state.openToHeldClients === true);
    const checkRes = await gate.check(ctx, open);
    if (!checkRes.ok) {
      state.errorCode = checkRes.error.code;
      return httpRefusalToResponse(checkRes.error);
    }
    return next(state);
  };
}

/**
 * Wraps a `ContextResolver` so that right after resolving a `Context`, every non-platform
 * client passes through the client lifecycle gate (matching Go `auth.Module.GateClients` and
 * Java `AuthContextResolver.gateClients`). A route with `openToHeldClients` lets a held client through.
 * Routes of a resource of their own (`forResource`, the MCP endpoint) are gated too.
 */
export function gateContextResolver<R extends ContextResolver>(
  resolver: R,
  gate: ClientGateChecker,
  opts?: {
    readonly openToHeld?: (state: HttpRequestState) => boolean;
  },
): R extends ResourceResolver ? ResourceResolver : ContextResolver {
  const gated = async (
    resolved: Result<Context, ServiceError>,
    state: HttpRequestState,
  ): Promise<Result<Context, ServiceError>> => {
    if (!resolved.ok || ClientId.isPlatform(resolved.value.client)) return resolved;
    const open = opts?.openToHeld ? opts.openToHeld(state) : state.openToHeldClients === true;
    const checkRes = await gate.check(resolved.value, open);
    return checkRes.ok ? resolved : err(httpRefusalToServiceError(checkRes.error));
  };
  const out: ContextResolver = {
    resolve: async (request, correlationId, state) =>
      gated(await resolver.resolve(request, correlationId, state), state),
  };
  if (!isResourceResolver(resolver)) return out as never;
  const both: ResourceResolver = {
    ...out,
    resolveResource: async (request, correlationId, state, audience) =>
      gated(await resolver.resolveResource(request, correlationId, state, audience), state),
  };
  return both as never;
}

// ---------------------------------------------------------------------------
// Per-client fan-out (`eachClient` / `registry.each`, contract §4.4)
// ---------------------------------------------------------------------------

export interface ClientResult<R, E = unknown> {
  readonly client: ClientId;
  readonly outcome: Result<R, E>;
}

/**
 * Runs `task` for every client in `clients`, one after the other and each once: a failure, or a
 * throw, is that client's outcome and the others go on. An aborted `signal` ends the round before the
 * next client. Each turn has a span of its own inside a trace (contract §4.4).
 */
export async function eachClient<R, E = unknown>(
  base: Context,
  clients: readonly ClientId[],
  task: (ctx: Context) => Promise<Result<R, E>>,
  signal?: AbortSignal,
  logger?: Logger,
): Promise<readonly ClientResult<R, E>[]> {
  const results: ClientResult<R, E>[] = [];
  for (const client of new Set(clients)) {
    if (signal?.aborted) break;
    const cx = forClient(base, client);
    const outcome = await clientTurn(client, cx.correlation, async (span): Promise<Result<R, E>> => {
      let failure: unknown;
      try {
        const res = await task(cx);
        if (res.ok) return res;
        failure = res.error;
      } catch (e: unknown) {
        failure = e;
      }
      span?.markFailed("work for client failed", spanErrorType(failure));
      logger?.error("work for client failed", { client, error: failureText(failure) }, cx);
      return err(failure as E);
    });
    results.push({ client, outcome });
  }
  return results;
}

function failureText(e: unknown): string {
  const message = e !== null && typeof e === "object" ? (e as { message?: unknown }).message : e;
  return typeof message === "string" ? message : "unknown error";
}
