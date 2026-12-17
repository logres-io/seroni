package io.logres.seroni.trace;

/**
 * Names a span of another trace that this span follows from.
 *
 * @param traceId the other trace
 * @param spanId the span in it
 */
public record Link(TraceId traceId, SpanId spanId) {}
