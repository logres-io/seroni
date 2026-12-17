package io.logres.seroni.protect;

import java.time.Instant;

/**
 * The result of {@link Protector#destroy}: the two instants an erasure record carries
 * (data-protection contract section 8).
 *
 * @param at when the key was destroyed here: the instant in the marker
 * @param completeAfter the date after which no copy of the key can exist: {@code at} plus {@link
 *     Protector#ERASURE_WAIT}
 * @param already true when the key had been destroyed before this call; {@code at} is then the
 *     earlier instant
 */
public record Destroyed(Instant at, Instant completeAfter, boolean already) {}
