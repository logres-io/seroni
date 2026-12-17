/**
 * Concurrency limits for HTTP routes (resilience contract, section 2): a named {@link
 * io.logres.seroni.http.concurrency.ConcurrencyLimiter} holds a number of permits and a
 * bounded first-in first-out queue; the {@link
 * io.logres.seroni.http.concurrency.ConcurrencyLimit} middleware takes one per request,
 * answers {@code 503 OVERLOADED} when the queue is full or the wait ends, and {@code 429
 * CONCURRENCY_LIMITED} when one key holds too much.
 */
@NullMarked
package io.logres.seroni.http.concurrency;

import org.jspecify.annotations.NullMarked;
