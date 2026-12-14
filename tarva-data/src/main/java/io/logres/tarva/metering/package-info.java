/**
 * Metering (metering contract): meters declared in code ({@link
 * io.logres.tarva.metering.Meter}), usage recorded by the use case that caused it as one
 * {@code USAGE} row of the outbox ({@link io.logres.tarva.metering.Meters#record}, a plan
 * step), and quota checks before expensive work ({@link
 * io.logres.tarva.metering.Meters#check}). The platform owns the counts, the quotas and the
 * statements; the framework holds no counter and no price.
 *
 * <p>The platform's half as the module uses it is {@link
 * io.logres.tarva.metering.MeteringPlatform}; {@code PlatformMetering} in {@code
 * tarva-logres} is the real one and also adds the meters to the sync. A test stands in for
 * it with {@link io.logres.tarva.metering.MeteringTestPlatform}.
 */
@NullMarked
package io.logres.tarva.metering;

import org.jspecify.annotations.NullMarked;
