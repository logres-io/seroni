package io.logres.seroni.metering;

/**
 * An {@link Answer.Unavailable} as a failure: the platform could not be asked for a quota and the
 * check was made with {@link WhenUnavailable#REFUSE}. The metering module registers it with the
 * application's {@code Unavailability}, so a route that throws it is answered {@code 503
 * UNAVAILABLE} with {@code Retry-After: 1} (resilience contract section 1.8), logged at WARN.
 */
public final class QuotaUnavailableException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  private final String meter;

  /**
   * Creates the exception.
   *
   * @param meter the meter's code
   */
  public QuotaUnavailableException(String meter) {
    super("the platform could not be asked for the quota of " + meter, null, false, false);
    this.meter = meter;
  }

  /**
   * The meter.
   *
   * @return the meter's code
   */
  public String meter() {
    return meter;
  }
}
