import { getFieldPrincipalFromState } from "@seroni/auth";
import { err, ok, serviceError, type Context, type Result } from "@seroni/core";
import { problem, type HttpMiddleware } from "@seroni/http";
import type { PlatformClient } from "./platform.ts";
import { DispatchResults, type Receivers } from "./receivers.ts";
import type { ServingPlatform } from "./serve.ts";

// Field workers and the platform (docs/contracts/sessions-and-login.md sections 15.6 and 15.7).

const MAX_LIVE_CACHE = 4096;

/** Until when the platform's "active" answer holds, per login family (`sid`). */
class LiveCache {
  readonly #until = new Map<string, number>();

  fresh(sid: string, nowMs: number): boolean {
    const until = this.#until.get(sid);
    return until !== undefined && nowMs < until;
  }

  remember(sid: string, nowMs: number, untilMs: number): void {
    if (this.#until.size >= MAX_LIVE_CACHE) {
      for (const [k, u] of this.#until) if (nowMs >= u) this.#until.delete(k);
      const [first] = this.#until.keys();
      if (this.#until.size >= MAX_LIVE_CACHE && first !== undefined) this.#until.delete(first);
    }
    this.#until.set(sid, untilMs);
  }
}

export interface RequireLiveFieldOptions {
  /** How long an "active" answer is remembered per login family. Default 0: ask every time. */
  readonly maxAgeMs?: number;
}

/**
 * Route middleware for an action that cannot wait for a field access token to expire (opening a
 * gate): it asks the platform, with the application's service account (permission
 * `platform:iam:field-token:introspect`), whether the token is still active.
 *
 * - not active, or another worker's: `401 UNAUTHENTICATED` with `WWW-Authenticate: DPoP`;
 * - the platform cannot be asked, or the module is disabled: `503 UNAVAILABLE`, never let through;
 * - not a field worker's request: `403 FORBIDDEN`.
 *
 * Only active answers are remembered, so a revocation is seen at the first check after `maxAgeMs`.
 */
export function requireLiveField(
  on: Pick<ServingPlatform, "logger"> & { readonly platform: PlatformClient },
  opts: RequireLiveFieldOptions = {},
): HttpMiddleware {
  const maxAgeMs = opts.maxAgeMs ?? 0;
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new RangeError("requireLiveField: maxAgeMs must not be negative");
  const cache = new LiveCache();
  return async (state, next) => {
    const worker = getFieldPrincipalFromState(state);
    if (worker === undefined) {
      state.errorCode = "FORBIDDEN";
      return problem(serviceError(403, "FORBIDDEN", "this route needs a field worker"));
    }
    const asked = Number(on.platform.clock.now());
    if (maxAgeMs > 0 && cache.fresh(worker.sessionId, asked)) return next(state);
    const active = await introspect(on.platform, state.request, worker.workerId);
    if (!active.ok) {
      on.logger.warn("flowcatalyst: the field token could not be checked online", { error: active.error });
      state.errorCode = "UNAVAILABLE";
      return problem(serviceError(503, "UNAVAILABLE", "the sign-in cannot be checked right now; try again"));
    }
    if (!active.value) {
      state.errorCode = "UNAUTHENTICATED";
      const res = problem(serviceError(401, "UNAUTHENTICATED", "authentication is required"));
      res.headers.set("WWW-Authenticate", 'DPoP error="invalid_token"');
      return res;
    }
    if (maxAgeMs > 0) cache.remember(worker.sessionId, asked, asked + maxAgeMs);
    return next(state);
  };
}

async function introspect(platform: PlatformClient, request: Request, workerId: string): Promise<Result<boolean, string>> {
  const token = (request.headers.get("authorization") ?? "").slice("DPoP ".length);
  const res = await platform.exchange("POST", "/api/field-tokens/introspect", { json: { token } });
  if (!res.ok) return err(res.error.message);
  const answer = res.value as { readonly active?: unknown; readonly sub?: unknown } | null | undefined;
  if (answer === null || typeof answer !== "object" || typeof (answer.active ?? false) !== "boolean") {
    return err("the platform's answer to the field token introspection could not be read");
  }
  const sub = answer.sub ?? "";
  return ok(answer.active === true && (sub === "" || sub === workerId));
}

/** The event types of the revocations; the application declares a subscription to them. */
export const FIELD_WORKER_SUSPENDED_EVENT = "platform:iam:field-worker:suspended";
export const FIELD_DEVICE_REVOKED_EVENT = "platform:iam:field-device:revoked";
export const FIELD_SESSION_REVOKED_EVENT = "platform:iam:field-session:revoked";

/**
 * A revocation the platform announced. It is for application state (cached work, an open gate
 * session), not for token validity. A field the platform did not send is empty.
 */
export type FieldRevocation =
  | { readonly kind: "worker_suspended"; readonly workerId: string; readonly clientId: string }
  | { readonly kind: "device_revoked"; readonly deviceId: string; readonly clientId: string }
  | {
      readonly kind: "session_revoked";
      /** The login family (the token's `sid`); empty when every session of a worker or a device was revoked. */
      readonly sessionId: string;
      readonly workerId: string;
      readonly deviceId: string;
      readonly clientId: string;
      /** The platform's: `REUSE`, `ADMIN`, `WORKER_SUSPENDED`, `DEVICE_REVOKED`, ... */
      readonly reason: string;
    };

/** A throw is a transient failure: the platform delivers again. */
export type FieldRevocationHandler = (ctx: Context, event: FieldRevocation, signal: AbortSignal) => Promise<void> | void;

type Text = (key: string) => string;

const BUILDERS: readonly (readonly [string, (text: Text) => FieldRevocation | undefined])[] = [
  [
    FIELD_WORKER_SUSPENDED_EVENT,
    (text) =>
      text("workerId") === ""
        ? undefined
        : { kind: "worker_suspended", workerId: text("workerId"), clientId: text("clientId") },
  ],
  [
    FIELD_DEVICE_REVOKED_EVENT,
    (text) =>
      text("deviceId") === ""
        ? undefined
        : { kind: "device_revoked", deviceId: text("deviceId"), clientId: text("clientId") },
  ],
  [
    FIELD_SESSION_REVOKED_EVENT,
    (text) =>
      text("familyId") === "" && text("workerId") === "" && text("deviceId") === ""
        ? undefined
        : {
            kind: "session_revoked",
            sessionId: text("familyId"),
            workerId: text("workerId"),
            deviceId: text("deviceId"),
            clientId: text("clientId"),
            reason: text("reason"),
          },
  ],
];

/**
 * Registers a handler for the platform's three field revocation events on the default dispatch
 * endpoint. An event that does not say what it is about is rejected: it can never succeed.
 */
export function onFieldRevocation(receivers: Receivers, handler: FieldRevocationHandler): void {
  for (const [eventType, build] of BUILDERS) {
    receivers.onDispatch(eventType, async (ctx, delivery, signal) => {
      const data = delivery.data as Readonly<Record<string, unknown>> | null | undefined;
      const event = build((key) => {
        const v = typeof data === "object" ? data?.[key] : undefined;
        return typeof v === "string" ? v : "";
      });
      if (event === undefined) {
        return DispatchResults.reject(`the data of ${eventType} does not say which worker, device or session it is about`);
      }
      await handler(ctx, event, signal);
      return DispatchResults.ack();
    });
  }
}

/**
 * Whose push streams a revocation ends, for `Pushes.endStreams` of `@seroni/push-server`:
 * the worker's, the device's, or the login family's.
 */
export function pushHolder(event: FieldRevocation): {
  readonly principal?: string;
  readonly device?: string;
  readonly session?: string;
} {
  switch (event.kind) {
    case "worker_suspended":
      return { principal: event.workerId };
    case "device_revoked":
      return { device: event.deviceId };
    case "session_revoked":
      return {
        ...(event.sessionId !== "" ? { session: event.sessionId } : {}),
        ...(event.workerId !== "" ? { principal: event.workerId } : {}),
        ...(event.deviceId !== "" ? { device: event.deviceId } : {}),
      };
  }
}
