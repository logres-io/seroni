import type {
  ApplicationCode,
  CausationId,
  ClientId,
  CorrelationId,
  ExecutionId,
  Permission,
  PrincipalId,
} from "./brand.ts";

export type PrincipalKind = "user" | "service";

export type Principal = {
  readonly id: PrincipalId;
  readonly kind: PrincipalKind;
  readonly permissions: readonly Permission[];
};

/**
 * Who is behind a principal that is someone else: a supervisor, or a platform user, signed in as a
 * field worker (sessions-and-login contract section 15.5). The principal stays the subject.
 */
export type Actor = {
  readonly id: string;
  /** `field_worker` or `principal`. */
  readonly type: string;
  readonly name?: string;
};

export type Context = {
  readonly client: ClientId;
  readonly principal?: Principal;
  /** Who acts as the principal, when someone does; events and audit rows record it as the operator. */
  readonly actor?: Actor;
  readonly application?: ApplicationCode;
  /** `ANCHOR`, `PARTNER` or `CLIENT`, from the token or session; absent for a field worker. Operators-only gates read it. */
  readonly tier?: string;
  readonly correlation: CorrelationId;
  readonly causation?: CausationId;
  readonly execution?: ExecutionId;
};

export function createContext(opts: {
  readonly client: ClientId;
  readonly correlation: CorrelationId;
  readonly principal?: Principal;
  /** Needs a principal; one with a blank id is ignored. */
  readonly actor?: Actor;
  readonly application?: ApplicationCode;
  readonly tier?: string;
  readonly causation?: CausationId;
  readonly execution?: ExecutionId;
}): Context {
  const actor = opts.actor !== undefined && opts.actor.id.trim() !== "" ? opts.actor : undefined;
  if (actor !== undefined && opts.principal === undefined) {
    throw new TypeError("a Context with an actor needs the principal it acts as");
  }
  return Object.freeze({
    client: opts.client,
    correlation: opts.correlation,
    ...(opts.principal !== undefined ? { principal: opts.principal } : {}),
    ...(actor !== undefined ? { actor } : {}),
    ...(opts.application !== undefined ? { application: opts.application } : {}),
    ...(opts.tier !== undefined && opts.tier.trim() !== "" ? { tier: opts.tier.trim() } : {}),
    ...(opts.causation !== undefined ? { causation: opts.causation } : {}),
    ...(opts.execution !== undefined ? { execution: opts.execution } : {}),
  });
}

export function withCorrelation(ctx: Context, correlation: CorrelationId): Context {
  return Object.freeze({
    ...ctx,
    correlation,
  });
}

/**
 * The same number of `:`-separated segments, each held one `*` or equal (core contract). A bare `*`
 * is one segment, so it does not grant everything.
 */
export function permissionMatches(granted: string, required: string): boolean {
  if (required === "") return false;
  const gParts = granted.split(":");
  const rParts = required.split(":");
  if (gParts.length !== rParts.length) return false;
  for (let i = 0; i < gParts.length; i++) {
    if (gParts[i] !== "*" && gParts[i] !== rParts[i]) {
      return false;
    }
  }
  return true;
}

export function hasPermission(ctx: Context, required: Permission): boolean {
  if (!ctx.principal) return false;
  for (const granted of ctx.principal.permissions) {
    if (permissionMatches(granted, required)) {
      return true;
    }
  }
  return false;
}
