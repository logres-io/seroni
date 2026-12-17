import { contextLogFields, type Context, type Logger } from "@seroni/core";
import { current } from "./span.ts";

/**
 * Collects structured log correlation fields from the current AsyncLocalStorage active span
 * and an optional `Context`: `trace_id`, `span_id`, `client`, `correlation_id`, plus
 * `principal`, `principal_kind`, `application`, `causation_id`, `execution_id` when present
 * (`docs/contracts/tracing.md` §9).
 *
 * Never includes secrets, credentials, permissions, emails, or display names.
 */
export function logFields(ctx?: Context): Record<string, string> {
  const fields: Record<string, string> = {};
  const sc = current();
  if (sc !== undefined) {
    fields["trace_id"] = sc.traceId;
    fields["span_id"] = sc.spanId;
  }
  return ctx === undefined ? fields : { ...fields, ...contextLogFields(ctx) };
}

/**
 * Wraps a `Logger` so every log call automatically carries `trace_id`, `span_id`, and `Context`
 * correlation fields from the active AsyncLocalStorage span without duplicating caller-supplied keys.
 */
export function tracingLogger(inner: Logger): Logger {
  const merge = (
    fields?: Readonly<Record<string, unknown>>,
    ctx?: Context,
  ): Readonly<Record<string, unknown>> => {
    const auto = logFields(ctx);
    if (fields === undefined) return auto;
    return { ...auto, ...fields };
  };

  return {
    debug(msg, fields, ctx) {
      inner.debug(msg, merge(fields, ctx), ctx);
    },
    info(msg, fields, ctx) {
      inner.info(msg, merge(fields, ctx), ctx);
    },
    warn(msg, fields, ctx) {
      inner.warn(msg, merge(fields, ctx), ctx);
    },
    error(msg, fields, ctx) {
      inner.error(msg, merge(fields, ctx), ctx);
    },
  };
}
