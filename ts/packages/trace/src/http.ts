import { isStreamed, whenAnswered, withHeaders, type HttpMiddleware, type HttpRequestState } from "@seroni/http";
import { attrInt, attrStr, SpanKind, withSpan } from "./span.ts";
import { applyTraceKeep, rootOptionsFromIncoming, type Tracer } from "./tracer.ts";
import { extractHeaders, formatTraceparent, HEADER_TRACEPARENT } from "./wire.ts";

function typeOf(error: unknown): string {
  return error instanceof Error ? error.constructor?.name || error.name || "Error" : typeof error;
}

export interface TraceMiddlewareOptions {
  /** Application name used for `{application}:admin:tracing:capture` permission checks. */
  readonly application?: string;
  /**
   * Predicate deciding whether the incoming request's `sampled` flag should be trusted
   * (contract §7 rule 6: only verified/signed deliveries or valid platform service tokens).
   * Defaults to `false`.
   */
  readonly isVerified?: (state: HttpRequestState) => boolean;
}

/**
 * HTTP middleware for W3C Trace Context extraction, AsyncLocalStorage root `SERVER` span
 * propagation, `X-Trace-Keep` / `tracing-capture` evaluation, and `traceparent` response
 * injection (`docs/contracts/tracing.md` §3, §5, §6.1, §6.3, §7).
 */
export function traceMiddleware(
  tracer: Tracer,
  opts?: TraceMiddlewareOptions,
): HttpMiddleware {
  return async (state, next) => {
    const incoming = extractHeaders(state.request.headers);
    const verified = opts?.isVerified !== undefined ? opts.isVerified(state) : false;
    const initialRoute = state.matchedRoute || "<unmatched>";
    const rootOpts = rootOptionsFromIncoming(
      incoming,
      verified,
      tracer.clock.now(),
      [attrStr("http.request.method", state.method)],
    );

    const rootSpan = tracer.root(SpanKind.SERVER, `${state.method} ${initialRoute}`, rootOpts);
    const sc = rootSpan.context();
    state.traceParent = {
      traceId: sc.traceId,
      parentId: sc.spanId,
      flags: sc.sampled ? "01" : "00",
    };

    try {
      const response = await withSpan(rootSpan, () => next(state));

      const matched = state.matchedRoute || "<unmatched>";
      rootSpan.setName(`${state.method} ${matched}`);
      if (state.matchedRoute && state.matchedRoute !== "<unmatched>") {
        rootSpan.setAttr(attrStr("http.route", state.matchedRoute));
      }
      rootSpan.setAttr(attrInt("http.response.status_code", response.status));

      if (state.context !== undefined) {
        tracer.applyContext(rootSpan, state.context);
        applyTraceKeep(rootSpan, state.request.headers, state.context, opts?.application);
        rootSpan.setAttr(attrStr("fw.client", state.context.client));
        rootSpan.setAttr(attrStr("fw.correlation_id", state.context.correlation));
        if (state.context.principal !== undefined) {
          rootSpan.setAttr(attrStr("fw.principal", state.context.principal.id));
        }
        if (state.context.application !== undefined) {
          rootSpan.setAttr(attrStr("fw.application", state.context.application));
        }
      } else {
        rootSpan.setAttr(attrStr("fw.correlation_id", state.correlationId));
      }

      if (isStreamed(response)) rootSpan.markStream();

      if (response.status >= 500) {
        // Contract §6.3: fixed framework message, never raw error text.
        rootSpan.fail(`answered ${response.status}`);
      }

      // Write traceparent on every response (errors and 404s included, contract §3).
      const tp = formatTraceparent(rootSpan.context());
      const out = withHeaders(response, (h) => h.set(HEADER_TRACEPARENT, tp));
      // the span lasts as long as the answer: a stream's ends with the stream
      return whenAnswered(out, () => state.request.signal, (failure) => {
        if (failure !== undefined && !state.request.signal.aborted) {
          rootSpan.failWithType("the handler failed", typeOf(failure.error));
        }
        rootSpan.end();
      });
    } catch (error: unknown) {
      // Contract §6.3: fixed framework message, never raw error text.
      rootSpan.failWithType("the handler failed", typeOf(error));
      rootSpan.end();
      throw error;
    }
  };
}
