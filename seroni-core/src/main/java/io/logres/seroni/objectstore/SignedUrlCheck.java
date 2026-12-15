package io.logres.seroni.objectstore;

import java.time.Instant;

/**
 * The verdict on a request to the signed routes ({@link ObjectStores#verifySignedRequest}, contract
 * section 13.3).
 */
public sealed interface SignedUrlCheck {

  /**
   * The URL is one this application signed, for this store, and it has not expired.
   *
   * @param request what it allows
   */
  record Allowed(SignedRequest request) implements SignedUrlCheck {}

  /**
   * The URL is one this application signed, and it has expired ({@code 403 SIGNED_URL_EXPIRED}).
   *
   * @param expiredAt when it expired
   */
  record Expired(Instant expiredAt) implements SignedUrlCheck {}

  /**
   * The request is not a URL this application signed ({@code 403 SIGNED_URL_INVALID}): a missing or
   * doubled parameter, the wrong shape for the method, an unknown key id, a signature that does not
   * match, a store the routes do not serve. The reason is for a log line or a test, never for the
   * client: it would tell a prober which part of a forged URL to change. It never contains the
   * signature or a key.
   *
   * @param reason what was wrong
   */
  record Invalid(String reason) implements SignedUrlCheck {}
}
