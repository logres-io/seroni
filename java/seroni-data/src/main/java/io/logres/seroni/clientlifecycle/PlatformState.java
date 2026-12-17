package io.logres.seroni.clientlifecycle;

import io.logres.seroni.context.ClientId;
import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * What the platform says about one client to this application: the answer of {@code GET
 * /api/applications/{application}/client-states/{clientId}}. It never carries a name, a status
 * reason or a note.
 *
 * @param platformId the platform's id of the client ({@code clt_...})
 * @param client the client's identifier: the framework's client code
 * @param status {@link #ACTIVE}, {@link #SUSPENDED} or {@link #INACTIVE}
 * @param enabled whether the application is enabled for the client (the entitlement)
 * @param entitledAt when the entitlement row was created
 * @param offboarding the open offboarding of the client for this application; null when there is
 *     none (or it was cancelled or reported)
 * @param revision rises with every change to the answer
 */
public record PlatformState(
    String platformId,
    ClientId client,
    String status,
    boolean enabled,
    Instant entitledAt,
    @Nullable PlatformOffboarding offboarding,
    long revision) {

  /** The platform serves the client. */
  public static final String ACTIVE = "ACTIVE";

  /** The platform holds the client. */
  public static final String SUSPENDED = "SUSPENDED";

  /** The platform has deactivated the client. */
  public static final String INACTIVE = "INACTIVE";

  /** Recorded by the module when the platform no longer knows the client or its entitlement. */
  public static final String GONE = "GONE";

  /**
   * The answer for a client the platform no longer knows: only its ids; read with {@code found}
   * false.
   *
   * @param platformId the platform's id of the client
   * @param client the client's code
   * @return the answer
   */
  public static PlatformState gone(String platformId, ClientId client) {
    return new PlatformState(platformId, client, GONE, false, Instant.EPOCH, null, 0);
  }
}
