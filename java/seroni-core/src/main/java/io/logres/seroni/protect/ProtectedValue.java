package io.logres.seroni.protect;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import tools.jackson.core.JsonGenerator;
import tools.jackson.core.JsonParser;
import tools.jackson.databind.DeserializationContext;
import tools.jackson.databind.SerializationContext;
import tools.jackson.databind.ValueDeserializer;
import tools.jackson.databind.ValueSerializer;
import tools.jackson.databind.annotation.JsonDeserialize;
import tools.jackson.databind.annotation.JsonSerialize;

/**
 * The plaintext of a protected field while the program holds it (data-protection contract section
 * 5). {@link #toString()} is {@code Protected[****]}, so string concatenation, {@code String.format},
 * a record's {@code toString}, a collection's and every SLF4J placeholder print the mark and not the
 * text; the class is not {@link java.io.Serializable}, and writing it with a Jackson mapper fails
 * with a {@code DatabindException} whatever the mapper's settings (Jackson would otherwise write a
 * class without properties as {@code {}}). Reading it from JSON fails too, with a message that does
 * not repeat the input: wrap the request's string with {@link #of}. The plaintext
 * is taken out with {@link #reveal()}, the one call a reviewer searches for: a response type holds a
 * plain string that the handler filled with it, after the permission check.
 *
 * <p>Never put the revealed text on a span, in an exception's message, in an event or in an audit
 * row.
 */
@JsonSerialize(using = ProtectedValue.Refusal.class)
@JsonDeserialize(using = ProtectedValue.ReadRefusal.class)
public final class ProtectedValue {

  /** What every formatting path prints. */
  static final String REDACTED = "Protected[****]";

  private final String value;

  private ProtectedValue(String value) {
    this.value = value;
  }

  /**
   * Wraps a plaintext.
   *
   * @param plaintext the text
   * @return the value
   */
  public static ProtectedValue of(String plaintext) {
    return new ProtectedValue(plaintext);
  }

  /**
   * The plaintext. Do not log or print it.
   *
   * @return the text
   */
  public String reveal() {
    return value;
  }

  /**
   * Whether another value holds the same plaintext, in constant time: both are hashed with SHA-256
   * and the digests compared with {@link MessageDigest#isEqual}, so neither the content nor the
   * length shows in the timing.
   */
  @Override
  public boolean equals(Object other) {
    return other instanceof ProtectedValue v && MessageDigest.isEqual(sha256(value), sha256(v.value));
  }

  @Override
  public int hashCode() {
    // Constant on purpose: a hash of the content would leak information about it.
    return 0x9f07ec7;
  }

  /** {@code Protected[****]}. */
  @Override
  public String toString() {
    return REDACTED;
  }

  private static byte[] sha256(String text) {
    try {
      return MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
    } catch (NoSuchAlgorithmException e) {
      throw new IllegalStateException("SHA-256 is not available", e);
    }
  }

  /** The serializer that refuses: a response type holds a plain string, filled with {@link #reveal()}. */
  static final class Refusal extends ValueSerializer<ProtectedValue> {
    @Override
    public void serialize(ProtectedValue value, JsonGenerator gen, SerializationContext ctxt) {
      ctxt.reportBadDefinition(
          ProtectedValue.class,
          "a protected value is not written as JSON: put a plain string in the response type, filled with"
              + " reveal() after the permission check");
    }
  }

  /** The deserializer that refuses, without repeating the input in its message. */
  static final class ReadRefusal extends ValueDeserializer<ProtectedValue> {
    @Override
    public ProtectedValue deserialize(JsonParser p, DeserializationContext ctxt) {
      return ctxt.reportInputMismatch(
          ProtectedValue.class,
          "a protected value is not read from JSON: read a plain string and wrap it with ProtectedValue.of");
    }
  }
}
