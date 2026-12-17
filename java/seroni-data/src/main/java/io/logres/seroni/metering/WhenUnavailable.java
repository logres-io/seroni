package io.logres.seroni.metering;

/**
 * What a check answers when the platform cannot be asked (metering contract section 5). It is chosen
 * at every check, in code, and has no default: allowing everything or refusing everything during an
 * outage is a commercial decision, made where the work is.
 */
public enum WhenUnavailable {
  /**
   * The work goes ahead: the client is not stopped by the platform's trouble, and some usage over
   * quota is possible.
   */
  ALLOW,
  /**
   * The work is refused ({@link Answer.Unavailable}, {@code 503} from a route): for work whose cost
   * the business will not carry unbilled.
   */
  REFUSE
}
