import { serviceError } from "@seroni/core";
import { problem, type ContextResolver, type HttpMiddleware, type HttpRequestState } from "@seroni/http";
import { getFieldPrincipal } from "./field.ts";
import { BearerContextResolver, CombinedContextResolver, SessionContextResolver } from "./resolvers.ts";

/** How a request was signed in: the browser's session cookie, an access token, or a field worker's token. */
export type AuthSource = "SESSION" | "BEARER" | "FIELD";

function sourceReader(resolver: ContextResolver): (state: HttpRequestState) => AuthSource {
  if (resolver instanceof SessionContextResolver) return () => "SESSION";
  if (resolver instanceof BearerContextResolver) return () => "BEARER";
  if (!(resolver instanceof CombinedContextResolver)) {
    throw new TypeError("requireSource: give it the auth module's resolver, which says how a request is signed in");
  }
  // The combined resolver never falls back: an Authorization header settles who the caller is.
  return ({ request }) =>
    getFieldPrincipal(request) !== undefined ? "FIELD" : request.headers.has("authorization") ? "BEARER" : "SESSION";
}

/**
 * Route middleware for a route that must be, or must not be, opened by a kind of sign-in: 403
 * `FORBIDDEN` unless the request's Context came from one of `sources` (contract section 15.5). Use it
 * on a route that requires a Context.
 *
 * ```ts
 * route({ method: "POST", path: "/api/gate/open", auth: { context: true },
 *   middleware: [requireSource(auth.resolver, "FIELD")], handler });
 * ```
 */
export function requireSource(resolver: ContextResolver, ...sources: readonly [AuthSource, ...AuthSource[]]): HttpMiddleware {
  const sourceOf = sourceReader(resolver);
  return async (state, next) =>
    state.context !== undefined && sources.includes(sourceOf(state))
      ? next(state)
      : problem(serviceError(403, "FORBIDDEN", "this route does not accept this kind of sign-in"));
}
