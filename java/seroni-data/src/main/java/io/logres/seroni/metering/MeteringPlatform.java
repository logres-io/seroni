package io.logres.seroni.metering;

import java.time.Duration;
import java.time.Instant;
import org.jspecify.annotations.Nullable;

/**
 * The platform as the metering module uses it: the application's code there, whether it can be
 * asked, and the quota check. {@code PlatformMetering.platform()} in {@code seroni-logres}
 * makes the real one; {@link MeteringTestPlatform} stands in for it in tests.
 */
public interface MeteringPlatform {

  /**
   * The application's code on the platform, the first segment of every meter.
   *
   * @return the code
   */
  String application();

  /**
   * Whether the platform can be asked (false when the FlowCatalyst module is disabled).
   *
   * @return whether it is enabled
   */
  boolean enabled();

  /**
   * Asks the platform ({@code POST /api/usage/check}). An exception is an answer the platform did
   * not give: the check is unavailable. A refusal of the request itself (a meter the platform does
   * not hold, a client it does not serve) is a {@link CheckRefusedException}.
   *
   * @param question the question
   * @param timeout the longest wait for the answer ({@code metering.check.timeout})
   * @return the answer
   * @throws Exception when the platform did not answer
   */
  Reply check(Question question, Duration timeout) throws Exception;

  /**
   * A quota check as the platform is asked it.
   *
   * @param meter the meter's code
   * @param quantity the quantity about to be used
   * @param clientCode the client's code (the {@code Context}'s client)
   */
  record Question(String meter, long quantity, String clientCode) {}

  /**
   * The platform's answer to a {@link Question}.
   *
   * @param exceeded true when the quantity would take the client over a quota: {@code quota}, {@code
   *     used}, {@code window} and {@code windowEndsAt} then describe the exceeded window that ends last
   * @param limited true, for an allowed answer, when a quota is set: {@code remaining} (after this
   *     quantity), {@code window} and {@code windowEndsAt} then describe the tightest window
   * @param remaining what is left after this quantity, for a limited answer
   * @param quota the quota of the exceeded window
   * @param used the use in the exceeded window
   * @param window the window, or null when no quota is set
   * @param windowEndsAt the instant the window ends, or null when no quota is set
   */
  record Reply(
      boolean exceeded,
      boolean limited,
      long remaining,
      long quota,
      long used,
      @Nullable Window window,
      @Nullable Instant windowEndsAt) {

    /**
     * An allowed answer with no quota set.
     *
     * @return the reply
     */
    public static Reply unlimited() {
      return new Reply(false, false, 0, 0, 0, null, null);
    }

    /**
     * An allowed answer under a quota.
     *
     * @param remaining what is left after the quantity asked for
     * @param window the tightest window
     * @param endsAt when it ends
     * @return the reply
     */
    public static Reply allowed(long remaining, Window window, Instant endsAt) {
      return new Reply(false, true, remaining, 0, 0, window, endsAt);
    }

    /**
     * An exceeded answer.
     *
     * @param quota the window's quota
     * @param used the use in the window
     * @param window the window
     * @param endsAt when it ends
     * @return the reply
     */
    public static Reply exceeded(long quota, long used, Window window, Instant endsAt) {
      return new Reply(true, false, 0, quota, used, window, endsAt);
    }
  }
}
