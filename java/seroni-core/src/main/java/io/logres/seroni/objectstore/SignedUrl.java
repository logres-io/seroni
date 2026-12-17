package io.logres.seroni.objectstore;

import java.time.Instant;
import java.util.Map;

/**
 * A URL that gives whoever holds it one kind of access to one key until it expires (object-stores
 * contract section 12). It is a credential: hand it to the client it is for and nowhere else.
 * Printed as a whole ({@link #toString()}, a log line, a formatted string) it shows {@value
 * #REDACTED}; {@link #url()} is the text to send.
 *
 * @param method the HTTP method the URL accepts: {@code GET} or {@code PUT}
 * @param url the absolute URL
 * @param headers the headers the client must send with exactly these values ({@code Content-Type}
 *     for a write); a write's body must also be exactly the signed number of bytes
 * @param expiresAt when the URL stops working
 */
public record SignedUrl(String method, String url, Map<String, String> headers, Instant expiresAt) {

  /** What a signed URL prints as. */
  public static final String REDACTED = "[signed url]";

  /** Copies the headers. */
  public SignedUrl {
    headers = Map.copyOf(headers);
  }

  /**
   * The redaction, so a signed URL never reaches a log by accident.
   *
   * @return {@value #REDACTED}
   */
  @Override
  public String toString() {
    return REDACTED;
  }
}
