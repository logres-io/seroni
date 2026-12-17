const DRAIN = Symbol.for("seroni.http.drain");

/** Ties the server's drain to a request, for `draining`. */
export function bindDrain(request: Request, signal: AbortSignal): void {
  Object.defineProperty(request, DRAIN, { value: signal, enumerable: false, configurable: true });
}

/**
 * The signal that is aborted when the server of this request begins to shut down, before it waits for the
 * requests in flight. A handler that keeps its answer open ends then, so it does not hold the drain.
 * Undefined for a request that did not come through a compiled application.
 */
export function draining(request: object): AbortSignal | undefined {
  return (request as { readonly [DRAIN]?: AbortSignal })[DRAIN];
}
