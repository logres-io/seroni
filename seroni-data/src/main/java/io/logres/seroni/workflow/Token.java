package io.logres.seroni.workflow;

import java.util.Objects;

/**
 * A typed signal token namespace (for example {@code Token.of("manager-decision", Decision.class)})
 * bound to a concrete key at runtime via {@link #forKey(String)}.
 *
 * @param <T> payload type carried by signals on this token
 */
public final class Token<T> {

  private final String prefix;
  private final Class<T> payloadType;

  private Token(String prefix, Class<T> payloadType) {
    if (prefix.isBlank() || prefix.length() > 100) {
      throw new IllegalArgumentException("token prefix must be 1 to 100 non-blank characters");
    }
    this.prefix = prefix;
    this.payloadType = Objects.requireNonNull(payloadType, "payloadType");
  }

  /** Declares a typed token namespace. */
  public static <T> Token<T> of(String prefix, Class<T> payloadType) {
    return new Token<>(prefix, payloadType);
  }

  /** Returns the namespace prefix. */
  public String prefix() {
    return prefix;
  }

  /** Returns the expected signal payload type. */
  public Class<T> payloadType() {
    return payloadType;
  }

  /** Binds this token namespace to a concrete key (such as a run id or aggregate id). */
  public TokenRef<T> forKey(String key) {
    if (key.isBlank()) {
      throw new IllegalArgumentException("token key must not be blank");
    }
    return new TokenRef<>(prefix + ":" + key, payloadType);
  }
}
