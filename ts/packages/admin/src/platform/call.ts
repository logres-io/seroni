import type { ApplicationCode, Logger, Result, ServiceError, StartupError } from "@seroni/core";
import { err, ok, serviceError, startupError } from "@seroni/core";
import type { PlatformClient, PlatformError, PlatformExchangeOptions } from "@seroni/logres";
import type { BoundOperation } from "@seroni/openapi";
import type { AdminSection } from "../section.ts";
import { readAnswer, type AnswerReader } from "./answer.ts";

/** What the platform sections call; `PlatformClient` has it. */
export type AdminPlatformPort = Pick<PlatformClient, "exchange" | "enabled" | "application">;

/** A section whose data the platform holds. */
export interface PlatformAdmin {
  readonly section: AdminSection;
  /** Fails when the client is connected as another application than the section's. */
  bind(platform: AdminPlatformPort, logger: Logger): Result<readonly BoundOperation[], StartupError>;
}

/** The two errors every operation behind the platform has, after its own. */
export const PLATFORM_ERRORS = [
  { status: 502, code: "PLATFORM_ERROR", message: "the platform refused or could not be reached" },
  { status: 503, code: "PLATFORM_NOT_CONFIGURED", message: "the application has no platform connection" },
] as const;

export function checkApplication(
  application: ApplicationCode,
  platform: AdminPlatformPort,
): Result<void, StartupError> {
  return !platform.enabled || platform.application === application
    ? ok(undefined)
    : err(
        startupError([
          {
            module: "admin",
            key: "flowcatalyst.application",
            message: `the platform admin sections are for application '${application}' but flowcatalyst.application is '${platform.application}'`,
          },
        ]),
      );
}

export interface PlatformCall<T> {
  readonly method?: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly pathParams?: Readonly<Record<string, string>>;
  /** Blank values are not sent. */
  readonly query?: Readonly<Record<string, string | undefined>>;
  readonly json?: unknown;
  /** Reads the answer; left out for a call whose answer has no body. */
  readonly read?: (a: AnswerReader) => T;
  /** The answer to a platform 404; without it a 404 is a failed call. */
  readonly notFound?: ServiceError;
  /** `false` for the catalog reads, where a platform refusal carries nothing for the caller. */
  readonly classifyRejected?: boolean;
}

function rejected(e: PlatformError): ServiceError {
  const code = e.code === "" ? "REQUEST_REFUSED" : e.code === "FORBIDDEN" ? "CLIENT_NOT_AVAILABLE" : e.code;
  return serviceError(e.status >= 500 ? 502 : e.status, code, e.serverMessage || "the platform refused the request");
}

/** Makes one call as the application's service account and says what went wrong in the caller's terms. */
export async function callPlatform<T>(
  platform: AdminPlatformPort,
  logger: Logger,
  call: PlatformCall<T>,
): Promise<Result<T, ServiceError>> {
  if (!platform.enabled) {
    return err(
      serviceError(
        503,
        "PLATFORM_NOT_CONFIGURED",
        "the application has no platform connection (flowcatalyst.enabled is false)",
      ),
    );
  }
  const method = call.method ?? "GET";
  const query = Object.fromEntries(
    Object.entries(call.query ?? {}).filter((q): q is [string, string] => q[1] !== undefined && q[1].trim() !== ""),
  );
  const options: PlatformExchangeOptions = {
    query,
    classifyRejected: call.classifyRejected ?? true,
    expectJson: false,
    ...(call.pathParams !== undefined ? { pathParams: call.pathParams } : {}),
    ...(call.json !== undefined ? { json: call.json } : {}),
  };
  const raw = await platform.exchange(method, call.path, options);
  let kind: string;
  let cause: string;
  if (raw.ok) {
    if (call.read === undefined) return ok(undefined as T);
    const read = readAnswer(typeof raw.value === "string" ? raw.value : null, call.read);
    if (read.ok) return read;
    kind = "other";
    cause = read.error;
  } else {
    if (raw.error.kind === "not_found" && call.notFound !== undefined) return err(call.notFound);
    if (raw.error.kind === "rejected") return err(rejected(raw.error));
    kind = raw.error.kind;
    cause = raw.error.message;
  }
  // The cause can name hosts: it goes to the log, not to the caller.
  logger.warn("an admin call to the platform failed", { kind, error: cause });
  const message =
    kind !== "forbidden"
      ? "the platform could not be reached or answered with an error"
      : method === "GET"
        ? "the platform refused this read for the application's service account; it needs the platform's view permission for this resource"
        : "the platform refused this change for the application's service account; it needs the platform's permission to manage this resource";
  return err(serviceError(502, "PLATFORM_ERROR", message, {}, { logged: true }));
}

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** An id that could change the platform's path is one no record has: the platform is not asked. */
export function pathId(id: string, notFound: ServiceError): Result<string, ServiceError> {
  return ID_RE.test(id) ? ok(id) : err(notFound);
}

/** A page number or an offset, as an earlier answer gave it. */
export function cursorOf(after: string | undefined): Result<number, ServiceError> {
  if (after === undefined || after === "") return ok(0);
  const n = /^\d{1,15}$/.test(after) ? Number(after) : -1;
  return n >= 0 ? ok(n) : err(serviceError(400, "INVALID_CURSOR", "the cursor is not one this server gave"));
}

export const INVALID_CURSOR = {
  status: 400,
  code: "INVALID_CURSOR",
  message: "the cursor is not one this server gave",
} as const;

/** `{ [key]: text }`, or nothing when the platform sent no text or a blank one. */
export function opt<K extends string>(key: K, text: string): { readonly [P in K]?: string } {
  return (text.trim() === "" ? {} : { [key]: text }) as { readonly [P in K]?: string };
}
