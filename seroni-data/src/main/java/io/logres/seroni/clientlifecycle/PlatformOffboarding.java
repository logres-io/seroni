package io.logres.seroni.clientlifecycle;

import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * An offboarding the platform announced: the instant by which this application must have destroyed
 * the client's data and its key.
 *
 * @param id the platform's id of the offboarding ({@code cof_...})
 * @param announcedAt when the operator announced it
 * @param date the instant the data must be gone by
 * @param claimedAt when this application claimed it; null before a claim
 */
public record PlatformOffboarding(String id, Instant announcedAt, Instant date, @Nullable Instant claimedAt) {}
