package io.logres.seroni.protect;

/** How an {@link Protector#open open} ended: {@link Opened} or {@link Erased}. */
public sealed interface Opening {

  /**
   * The value opened.
   *
   * @param value the plaintext, in the type that cannot be printed
   */
  record Opened(ProtectedValue value) implements Opening {}

  /**
   * The value can no longer be read: the client's key was destroyed, the client has no key at all,
   * or the key the text was sealed under was retired from the ring. An expected outcome, to be shown
   * as such; it is not an error and not a {@code 500}.
   */
  record Erased() implements Opening {}
}
