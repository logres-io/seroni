import { err, fieldError, ok, type FieldError, type Result } from "./result.ts";

declare const BRAND: unique symbol;

export type Brand<T, Name extends string> = T & { readonly [BRAND]: Name };

/**
 * The single sanctioned cast for minting phantom brands after validation.
 */
export function unsafeBrand<T>(value: unknown): T {
  return value as T;
}

export type Id<K extends string> = string & { readonly [BRAND]: `id:${K}` };

const PREFIX_RE = /^[a-z][a-z0-9]*$/;
const TSID_RE = /^[0-9A-HJKMNP-TV-Z]{13}$/i;
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
const PRINCIPAL_ID_RE = /^[A-Za-z0-9._:@|/-]{1,200}$/;
const APPLICATION_CODE_RE = /^[a-z][a-z0-9-]{0,62}$/;
const CORRELATION_ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
const LOCK_NAME_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const SECRET_REF_RE = /^[a-z][a-z0-9-]*:[A-Za-z0-9._/-]{1,200}$/;
const PERMISSION_RE = /^([a-z][a-z0-9-]*|\*)(:([a-z][a-z0-9-]*|\*)){2,}$/;
const USE_CASE_NAME_RE = /^[a-z][a-z0-9-]*$/;
const EVENT_TYPE_RE = /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/;

export function isValidIdPrefix(prefix: string): boolean {
  return PREFIX_RE.test(prefix);
}

export function idParser<K extends string>(
  prefix: K,
): (raw: unknown) => Result<Id<K>, FieldError> {
  if (!isValidIdPrefix(prefix)) {
    throw new Error(`Invalid id prefix: ${prefix}`);
  }
  const expectedPrefix = `${prefix}_`;
  return (raw: unknown): Result<Id<K>, FieldError> => {
    if (typeof raw !== "string") {
      return err(fieldError("INVALID_ID", `Expected a ${prefix} id string.`));
    }
    if (!raw.startsWith(expectedPrefix)) {
      return err(fieldError("INVALID_ID", `Expected id with prefix '${expectedPrefix}'.`));
    }
    const suffix = raw.slice(expectedPrefix.length);
    if (!TSID_RE.test(suffix)) {
      return err(fieldError("INVALID_ID", `Expected a valid 13-character TSID after '${expectedPrefix}'.`));
    }
    return ok(unsafeBrand<Id<K>>(`${expectedPrefix}${suffix.toUpperCase()}`));
  };
}

export type ClientId = Brand<string, "ClientId">;
export const PLATFORM_CLIENT_ID: ClientId = unsafeBrand<ClientId>("_platform");

export const ClientId = {
  PLATFORM: PLATFORM_CLIENT_ID,
  parse(raw: unknown): Result<ClientId, FieldError> {
    if (typeof raw !== "string" || !CLIENT_ID_RE.test(raw)) {
      return err(fieldError("INVALID_CLIENT_ID", "Client id must match [A-Za-z0-9._-]{1,100}."));
    }
    return ok(unsafeBrand<ClientId>(raw));
  },
  of(raw: string): ClientId {
    const res = ClientId.parse(raw);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  },
  isPlatform(id: ClientId): boolean {
    return id === PLATFORM_CLIENT_ID;
  },
} as const;

export type PrincipalId = Brand<string, "PrincipalId">;
export const PrincipalId = {
  parse(raw: unknown): Result<PrincipalId, FieldError> {
    if (typeof raw !== "string" || raw.trim().length === 0 || !PRINCIPAL_ID_RE.test(raw)) {
      return err(fieldError("INVALID_PRINCIPAL_ID", "Invalid principal id."));
    }
    return ok(unsafeBrand<PrincipalId>(raw));
  },
  of(raw: string): PrincipalId {
    const res = PrincipalId.parse(raw);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  },
} as const;

export type ApplicationCode = Brand<string, "ApplicationCode">;
export const ApplicationCode = {
  parse(raw: unknown): Result<ApplicationCode, FieldError> {
    if (typeof raw !== "string" || !APPLICATION_CODE_RE.test(raw)) {
      return err(
        fieldError("INVALID_APPLICATION_CODE", "Application code must match [a-z][a-z0-9-]{0,62}."),
      );
    }
    return ok(unsafeBrand<ApplicationCode>(raw));
  },
  of(raw: string): ApplicationCode {
    const res = ApplicationCode.parse(raw);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  },
} as const;

export type CorrelationId = Brand<string, "CorrelationId">;
export const CorrelationId = {
  parse(raw: unknown): Result<CorrelationId, FieldError> {
    if (typeof raw !== "string" || !CORRELATION_ID_RE.test(raw)) {
      return err(
        fieldError("INVALID_CORRELATION_ID", "Correlation id must match [A-Za-z0-9._-]{1,100}."),
      );
    }
    return ok(unsafeBrand<CorrelationId>(raw));
  },
  of(raw: string): CorrelationId {
    const res = CorrelationId.parse(raw);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  },
  isValid(raw: string): boolean {
    return CORRELATION_ID_RE.test(raw);
  },
} as const;

export type CausationId = Brand<string, "CausationId">;
export const CausationId = {
  parse(raw: unknown): Result<CausationId, FieldError> {
    if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > 200) {
      return err(fieldError("INVALID_CAUSATION_ID", "Causation id must be 1 to 200 characters."));
    }
    return ok(unsafeBrand<CausationId>(raw));
  },
  of(raw: string): CausationId {
    const res = CausationId.parse(raw);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  },
} as const;

export type ExecutionId = Brand<string, "ExecutionId">;
export const ExecutionId = {
  parse(raw: unknown): Result<ExecutionId, FieldError> {
    if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > 200) {
      return err(fieldError("INVALID_EXECUTION_ID", "Execution id must be 1 to 200 characters."));
    }
    return ok(unsafeBrand<ExecutionId>(raw));
  },
  of(raw: string): ExecutionId {
    const res = ExecutionId.parse(raw);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  },
} as const;

export type LockKeyScope = "service" | "client";

export type LockKey = {
  readonly scope: LockKeyScope;
  readonly clientId?: ClientId;
  readonly name: string;
  readonly stored: string;
};

export const LockKey = {
  service(name: string): LockKey {
    if (!LOCK_NAME_RE.test(name)) {
      throw new Error(`Invalid lock key name '${name}': must match [A-Za-z0-9._:-]{1,200}`);
    }
    return Object.freeze({
      scope: "service" as const,
      name,
      stored: `svc:${name}`,
    });
  },
  client(clientId: ClientId, name: string): LockKey {
    if (!LOCK_NAME_RE.test(name)) {
      throw new Error(`Invalid lock key name '${name}': must match [A-Za-z0-9._:-]{1,200}`);
    }
    return Object.freeze({
      scope: "client" as const,
      clientId,
      name,
      stored: `client:${clientId}:${name}`,
    });
  },
} as const;

export type SecretRef = Brand<string, "SecretRef">;
export const SecretRef = {
  parse(raw: unknown): Result<SecretRef, FieldError> {
    if (typeof raw !== "string" || !SECRET_REF_RE.test(raw)) {
      return err(fieldError("INVALID_SECRET_REF", "Secret reference must be <store>:<name>."));
    }
    return ok(unsafeBrand<SecretRef>(raw));
  },
  of(raw: string): SecretRef {
    const res = SecretRef.parse(raw);
    if (!res.ok) throw new Error(res.error.message);
    return res.value;
  },
} as const;

export type Permission = Brand<string, "Permission">;
export function permission(raw: string): Permission {
  if (!PERMISSION_RE.test(raw)) {
    throw new Error(`Invalid permission '${raw}': expected colon-separated lowercase segments`);
  }
  return unsafeBrand<Permission>(raw);
}

export type UseCaseName = Brand<string, "UseCaseName">;
export function useCaseName(raw: string): UseCaseName {
  if (!USE_CASE_NAME_RE.test(raw) || raw.length > 100) {
    throw new Error(`Invalid use case name '${raw}': expected [a-z][a-z0-9-]*`);
  }
  return unsafeBrand<UseCaseName>(raw);
}

export type EventTypeCode = Brand<`${string}:${string}:${string}:${string}`, "EventTypeCode">;
export function eventTypeCode(raw: string): EventTypeCode {
  if (!EVENT_TYPE_RE.test(raw) || raw.length > 255) {
    throw new Error(
      `Invalid event type '${raw}': expected {app}:{domain}:{aggregate}:{action}`,
    );
  }
  return unsafeBrand<EventTypeCode>(raw);
}
