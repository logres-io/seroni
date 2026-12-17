import { withOrigin } from "./errlog.ts";

export type Ok<T> = { readonly ok: true; readonly value: T };
export type Err<E> = { readonly ok: false; readonly error: E };
export type Result<T, E> = Ok<T> | Err<E>;

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

export function isOk<T, E>(r: Result<T, E>): r is Ok<T> {
  return r.ok;
}

export function isErr<T, E>(r: Result<T, E>): r is Err<E> {
  return !r.ok;
}

export function map<T, U, E>(r: Result<T, E>, fn: (value: T) => U): Result<U, E> {
  return r.ok ? ok(fn(r.value)) : r;
}

export function mapErr<T, E, F>(r: Result<T, E>, fn: (error: E) => F): Result<T, F> {
  return r.ok ? r : err(fn(r.error));
}

export function andThen<T, U, E>(
  r: Result<T, E>,
  fn: (value: T) => Result<U, E>,
): Result<U, E> {
  return r.ok ? fn(r.value) : r;
}

export function unwrapOr<T, E>(r: Result<T, E>, fallback: T): T {
  return r.ok ? r.value : fallback;
}

export type FieldError = {
  readonly code: string;
  readonly message: string;
};

export function fieldError(code: string, message: string): FieldError {
  return { code, message };
}

/** Map from field path to "<code>: <message>" (first error per field). */
export type Violations = Readonly<Record<string, string>>;

export function formatViolation(error: FieldError): string {
  return `${error.code}: ${error.message}`;
}

export type ResultValues<R extends Record<string, Result<unknown, FieldError>>> = {
  readonly [K in keyof R]: R[K] extends Result<infer T, FieldError> ? T : never;
};

/**
 * Collects every error of a record of Results into Violations (field -> "<code>: <message>"),
 * or returns all unwrapped values when every field succeeded.
 */
export function all<R extends Record<string, Result<unknown, FieldError>>>(
  results: R,
): Result<ResultValues<R>, Violations> {
  const values: Record<string, unknown> = {};
  const violations: Record<string, string> = {};
  let hasError = false;
  for (const [key, res] of Object.entries(results)) {
    if (res.ok) {
      values[key] = res.value;
    } else {
      hasError = true;
      if (violations[key] === undefined) {
        violations[key] = formatViolation(res.error);
      }
    }
  }
  if (hasError) {
    return err(violations);
  }
  return ok(values as ResultValues<R>);
}

export const ErrorKind = {
  VALIDATION: "VALIDATION",
  AUTHORIZATION: "AUTHORIZATION",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  BUSINESS_RULE: "BUSINESS_RULE",
  INTERNAL: "INTERNAL",
} as const;

export type ErrorKind = (typeof ErrorKind)[keyof typeof ErrorKind];

export function errorKindToHttpStatus(kind: ErrorKind): number {
  switch (kind) {
    case "VALIDATION":
      return 400;
    case "AUTHORIZATION":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "BUSINESS_RULE":
      return 409;
    case "INTERNAL":
      return 500;
  }
}

export interface ServiceError {
  readonly httpStatus: number;
  readonly code: string;
  readonly message: string;
  readonly details: Readonly<Record<string, string>>;
  readonly kind?: ErrorKind;
  readonly logged?: boolean;
  /** Answered as `Retry-After`, in whole seconds (at least 1). */
  readonly retryAfterSeconds?: number;
  /** Set by `unavailableError`: something the request needs is refused for now, which is logged at WARN. */
  readonly unavailable?: true;
  /** Where it was made, for the log: `serviceError` sets it, not enumerable. */
  readonly origin?: string;
}

export function serviceError(
  httpStatus: number,
  code: string,
  message: string,
  details: Readonly<Record<string, string>> = {},
  extra?: { readonly kind?: ErrorKind; readonly logged?: boolean; readonly origin?: string },
): ServiceError {
  const error: ServiceError = {
    httpStatus,
    code,
    message,
    details,
    ...(extra?.kind !== undefined ? { kind: extra.kind } : {}),
    ...(extra?.logged !== undefined ? { logged: extra.logged } : {}),
    ...(extra?.origin !== undefined ? { origin: extra.origin } : {}),
  };
  if (extra?.origin === undefined) withOrigin(error, serviceError);
  return error;
}

/**
 * `503 UNAVAILABLE`: a service the request needs is unavailable, such as behind an open circuit breaker
 * (resilience contract section 1.8). `retryAfterMs` is answered as `Retry-After`, rounded up, at least 1 s.
 */
export function unavailableError(retryAfterMs?: number): ServiceError {
  const wait = retryAfterMs !== undefined && retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : 1;
  const error: ServiceError = {
    httpStatus: 503,
    code: "UNAVAILABLE",
    message: "a service this request needs is unavailable",
    details: {},
    retryAfterSeconds: wait,
    unavailable: true,
  };
  withOrigin(error, unavailableError);
  return error;
}

export type StartupProblem = {
  readonly message: string;
  readonly module?: string;
  readonly key?: string;
};

export type StartupError = {
  readonly kind: "startup-error";
  readonly problems: readonly StartupProblem[];
};

export function startupError(problems: readonly (string | StartupProblem)[]): StartupError {
  return {
    kind: "startup-error",
    problems: problems.map((p) => (typeof p === "string" ? { message: p } : p)),
  };
}

/** One line per problem. A message that does not name its key itself gets the module and key in front. */
export function formatStartupError(error: StartupError): string {
  return error.problems
    .map((p) => {
      if (p.key === undefined || p.message.includes(p.key)) return p.message;
      return `${p.module !== undefined ? `module '${p.module}': ` : ""}key '${p.key}': ${p.message}`;
    })
    .join("\n");
}
