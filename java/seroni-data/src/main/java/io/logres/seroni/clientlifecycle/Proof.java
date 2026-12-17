package io.logres.seroni.clientlifecycle;

import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * What the report of a purge tells the platform: the instants of a completed purge.
 *
 * @param purgeStartedAt when the purge started
 * @param keyDestroyedAt when the client's data key was destroyed; null when the application held
 *     none
 * @param purgedAt when the purge was complete
 * @param noCopyAfter the instant after which no copy of the data exists, backups included
 */
public record Proof(Instant purgeStartedAt, @Nullable Instant keyDestroyedAt, Instant purgedAt, Instant noCopyAfter) {}
