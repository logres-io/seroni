package io.logres.seroni.protect;

/** One entry of a client's key ring. Not a record: its key must never reach a {@code toString}. */
final class RingKey {

  private final String kid;
  private final byte[] key;

  RingKey(String kid, byte[] key) {
    this.kid = kid;
    this.key = key.clone();
  }

  String kid() {
    return kid;
  }

  /** The key material; the caller does not keep or change it. */
  byte[] key() {
    return key;
  }

  @Override
  public String toString() {
    return "RingKey[" + kid + "]";
  }
}
