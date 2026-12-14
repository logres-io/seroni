/**
 * Server-sent event streams with heartbeats, {@code Last-Event-ID} replay from the application's
 * own log, and an end on shutdown before the HTTP server drains ({@link
 * io.logres.tarva.http.sse.EventStreams}).
 */
@NullMarked
package io.logres.tarva.http.sse;

import org.jspecify.annotations.NullMarked;
