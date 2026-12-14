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

export type Context = {
  readonly client: ClientId;
  readonly principal?: Principal;
  readonly application?: ApplicationCode;
  readonly correlation: CorrelationId;
  readonly causation?: CausationId;
  readonly execution?: ExecutionId;
};

export function createContext(opts: {
  readonly client: ClientId;
  readonly correlation: CorrelationId;
  readonly principal?: Principal;
  readonly application?: ApplicationCode;
  readonly causation?: CausationId;
  readonly execution?: ExecutionId;
}): Context {
  return Object.freeze({
    client: opts.client,
    correlation: opts.correlation,
    ...(opts.principal !== undefined ? { principal: opts.principal } : {}),
    ...(opts.application !== undefined ? { application: opts.application } : {}),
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
 * Checks whether a principal holds a permission (exact match or wildcard segment match).
 */
export function permissionMatches(granted: string, required: string): boolean {
  if (granted === required || granted === "*") return true;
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
