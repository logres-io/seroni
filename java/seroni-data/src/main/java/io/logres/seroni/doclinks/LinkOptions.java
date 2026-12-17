package io.logres.seroni.doclinks;

import java.time.Duration;
import org.jspecify.annotations.Nullable;

/**
 * The expiry and the use limit of a link (contract section 4.3). They are checked when the link is
 * made ({@link DocumentLinks#create}), which refuses them with {@code INVALID_EXPIRY} or {@code
 * INVALID_MAX_USES}.
 *
 * @param expiry how long the link works, from the moment it is made: {@link
 *     DocumentLinks#MIN_EXPIRY} to {@link DocumentLinks#MAX_EXPIRY}. The link stops at that instant
 *     whatever its uses
 * @param maxUses how many redirects the link answers, 1 to {@link DocumentLinks#MAX_USES_LIMIT};
 *     null for no limit
 */
public record LinkOptions(Duration expiry, @Nullable Integer maxUses) {

  /**
   * The defaults: {@link DocumentLinks#DEFAULT_EXPIRY} (30 days), no use limit.
   *
   * @return the options
   */
  public static LinkOptions defaults() {
    return new LinkOptions(DocumentLinks.DEFAULT_EXPIRY, null);
  }

  /**
   * A link that works for {@code expiry}, with no use limit.
   *
   * @param expiry 1 hour to 90 days
   * @return the options
   */
  public static LinkOptions expiresIn(Duration expiry) {
    return new LinkOptions(expiry, null);
  }

  /**
   * These options with a use limit: a use is a redirect answered. Mail security products fetch
   * links before the person clicks, so a limit below about 5 is often spent before the reader sees
   * the document.
   *
   * @param n 1 to 1,000
   * @return a copy with the limit
   */
  public LinkOptions maxUses(int n) {
    return new LinkOptions(expiry, n);
  }

  /**
   * These options with another expiry.
   *
   * @param value 1 hour to 90 days
   * @return a copy with the expiry
   */
  public LinkOptions withExpiry(Duration value) {
    return new LinkOptions(value, maxUses);
  }
}
