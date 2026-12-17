package io.logres.seroni.metering;

/**
 * The platform refusing a quota check ({@code 4xx}): a meter that was not synced ({@code
 * METER_NOT_FOUND}), another application's meter, a client the application does not serve. It is a
 * bug in the application, not an outcome: the check is unavailable and the module logs it at ERROR.
 */
public final class CheckRefusedException extends RuntimeException {

  private static final long serialVersionUID = 1L;

  private final int status;
  private final String code;

  /**
   * Creates the exception.
   *
   * @param status the HTTP status the platform answered
   * @param code the platform's error code, or an empty text
   */
  public CheckRefusedException(int status, String code) {
    super("the platform refused the usage check: " + code, null, false, false);
    this.status = status;
    this.code = code;
  }

  /**
   * The HTTP status.
   *
   * @return the status
   */
  public int status() {
    return status;
  }

  /**
   * The platform's code.
   *
   * @return the code
   */
  public String code() {
    return code;
  }
}
