import { serviceError, type Logger, type ServiceError } from "@seroni/core";
import { problem, type HttpMiddleware } from "./types.ts";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The origin of a URL as browsers compare it: scheme and host in lower case, the port unless it is the default. */
export function originOf(u: URL): string {
  const scheme = u.protocol.slice(0, -1).toLowerCase();
  let host = u.hostname.toLowerCase();
  if (host.includes(":") && !host.startsWith("[")) host = `[${host}]`;
  const port = u.port;
  const isDefault = port === "" || (scheme === "https" && port === "443") || (scheme === "http" && port === "80");
  return isDefault ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

/** An Origin header value as an origin; `""` when it is not one (no scheme or host, or it has a path). */
function normalisedOrigin(value: string): string {
  const v = value.trim();
  try {
    const u = new URL(v);
    if (u.hostname === "" || v.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "") !== "") return "";
    return originOf(u);
  } catch {
    return "";
  }
}

function isJsonMedia(contentType: string | null): boolean {
  if (contentType === null || contentType === "") return false;
  const media = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return media === "application/json" || (media.startsWith("application/") && media.endsWith("+json"));
}

const MEDIA_PARAMETERS = /^(?:\s*;\s*[^\s;="]+=(?:[^\s;="]+|"(?:[^"\\]|\\.)*"))*\s*;?\s*$/;

/** A form's media type, with well-formed parameters: a form without its boundary cannot be read. */
function isFormMedia(contentType: string | null): boolean {
  const value = contentType ?? "";
  const end = value.indexOf(";");
  if (end >= 0 && !MEDIA_PARAMETERS.test(value.slice(end))) return false;
  const media = (end < 0 ? value : value.slice(0, end)).trim().toLowerCase();
  return media === "application/x-www-form-urlencoded" || media === "multipart/form-data";
}

function hasBody(request: Request): boolean {
  if (request.headers.has("transfer-encoding")) return true;
  const length = request.headers.get("content-length");
  // a length that is not a number is taken as a body
  return length !== null && length !== "" ? !/^\s*0+\s*$/.test(length) : request.body !== null;
}

const FORMS = Symbol.for("seroni.http.acceptForms");

/** Ties the matched route's `acceptForms` to the request, for `isFormRoute`. */
export function bindFormRoute(request: Request): void {
  Object.defineProperty(request, FORMS, { value: true, enumerable: false, configurable: true });
}

/** True when the request was matched to a route that takes form bodies (`acceptForms`). The sessions guard reads it. */
export function isFormRoute(request: Request): boolean {
  return (request as { readonly [FORMS]?: boolean })[FORMS] === true;
}

export interface CsrfGuardOptions {
  /** `auth.public-base-url`. */
  readonly publicBaseUrl: string;
  /** A request with neither `Sec-Fetch-Site` nor `Origin` is refused (default true: the sessions guard). */
  readonly refuseWithoutProvenance?: boolean;
  /** A form body is accepted too (a server-rendered form route). */
  readonly acceptForms?: boolean;
  readonly logger?: Logger;
}

/**
 * The platform's F16 rules for unsafe requests (sessions-and-login contract 7.2): Fetch Metadata, then
 * Origin against the public base URL, then a JSON body; no token. Returns the
 * refusal (`403 CROSS_ORIGIN_REQUEST` or `415 UNSUPPORTED_MEDIA_TYPE`) or `null`.
 */
export function csrfCheck(request: Request, opts: CsrfGuardOptions): ServiceError | null {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return null;
  const origin = originOf(new URL(opts.publicBaseUrl));
  const site = request.headers.get("sec-fetch-site");
  const sent = request.headers.get("origin") ?? "";
  let allowed: boolean;
  if (site !== null) {
    // present, even empty: an empty value is not "none"
    const s = site.trim().toLowerCase();
    allowed = s === "same-origin" || s === "none";
  } else if (sent !== "") {
    allowed = normalisedOrigin(sent) === origin;
  } else {
    allowed = opts.refuseWithoutProvenance === false;
  }
  if (!allowed) {
    const clean = (v: string | null): string =>
      v === null || v === "" ? "-" : v.slice(0, 100).replace(/[\u0000-\u001f\u007f]/g, "?");
    opts.logger?.info("refused a cross-origin request", {
      method: request.method,
      path: new URL(request.url).pathname,
      sec_fetch_site: clean(site),
      origin: clean(sent),
    });
    return serviceError(403, "CROSS_ORIGIN_REQUEST", "cross-origin requests are not allowed here");
  }
  if (hasBody(request)) {
    const ct = request.headers.get("content-type");
    if (!isJsonMedia(ct) && !(opts.acceptForms === true && isFormMedia(ct))) {
      return serviceError(415, "UNSUPPORTED_MEDIA_TYPE", "content type must be application/json");
    }
  }
  return null;
}

/** Route or global middleware for an application's own public unsafe routes (a sign-up form): the same rules, but a request with neither header passes. */
export function publicFormGuard(opts: Omit<CsrfGuardOptions, "refuseWithoutProvenance" | "acceptForms">): HttpMiddleware {
  return async (state, next) => {
    const refusal = csrfCheck(state.request, { ...opts, refuseWithoutProvenance: false });
    return refusal !== null ? problem(refusal) : next(state);
  };
}
