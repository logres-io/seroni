package io.logres.seroni.workflow;

import java.util.Objects;

/**
 * A concrete typed wait token reference (e.g. {@code manager-decision:wfr_01...}).
 *
 * @param <T> signal payload type
 */
public final class TokenRef<T> {

  private final String raw;
  private final Class<T> payloadType;

  TokenRef(String raw, Class<T> payloadType) {
    String trimmed = raw.trim();
    if (trimmed.isEmpty() || trimmed.length() > 255) {
      throw new IllegalArgumentException("workflow wait token must be 1 to 255 characters");
    }
    this.raw = trimmed;
    this.payloadType = Objects.requireNonNull(payloadType, "payloadType");
  }

  /** Creates a concrete typed token reference directly from its raw token string. */
  public static <T> TokenRef<T> raw(String token, Class<T> payloadType) {
    return new TokenRef<>(token, payloadType);
  }

  /** Returns the concrete token string stored in {@code fw_workflow_waits}. */
  public String raw() {
    return raw;
  }

  /** Returns the expected payload type. */
  public Class<T> payloadType() {
    return payloadType;
  }

  @Override
  public String toString() {
    return raw;
  }
}
