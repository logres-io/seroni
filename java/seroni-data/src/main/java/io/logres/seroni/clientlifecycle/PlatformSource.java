package io.logres.seroni.clientlifecycle;

import java.time.Instant;
import java.util.List;
import java.util.Optional;

/**
 * What the module asks of the platform. {@code ClientLifecycleReceiverModule} in {@code
 * seroni-logres} implements it with the application's service account; {@link
 * ClientLifecycleTestPlatform} has one a test drives. Every method throws when the platform cannot
 * be reached; the module then tries again later.
 */
public interface PlatformSource {

  /**
   * Every client that has an entitlement row for the application.
   *
   * @return the answers
   * @throws Exception when the platform cannot be asked
   */
  List<PlatformState> list() throws Exception;

  /**
   * One client by its platform id.
   *
   * @param platformId the platform's id of the client
   * @return the answer; empty when the platform no longer knows the client or its entitlement (the
   *     module reads that as gone)
   * @throws Exception when the platform cannot be asked
   */
  Optional<PlatformState> one(String platformId) throws Exception;

  /**
   * Tells the platform the application is about to purge under the offboarding.
   *
   * @param offboardingId the offboarding's id
   * @return the platform's answer
   * @throws Exception when the platform cannot be asked
   */
  ClaimAnswer claim(String offboardingId) throws Exception;

  /**
   * Tells the platform the purge is complete.
   *
   * @param offboardingId the offboarding's id
   * @param proof the purge's instants
   * @return when the platform recorded the report
   * @throws Exception when the platform cannot be told
   */
  Instant report(String offboardingId, Proof proof) throws Exception;
}
