package io.logres.seroni.usecase;

import java.net.URI;
import java.util.Objects;
import java.util.regex.Pattern;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * A dispatch job's code bound to the type of its payload, declared once next to the payload type
 * (write-path contract, section 7b):
 *
 * <pre>{@code
 * public record InvoiceExport(String invoiceId, int copies) {
 *   public static final JobType<InvoiceExport> BILLING_EXPORT =
 *       JobType.of("orders:billing:export", InvoiceExport.class);
 * }
 *
 * DispatchJob job =
 *     InvoiceExport.BILLING_EXPORT.builder(exportUrl, new InvoiceExport("inv_9", 2))
 *         .messageGroup("invoice:inv_9")
 *         .build();
 * }</pre>
 *
 * <p>The sender makes the job with {@link #builder} and the receiver registers its handler with the
 * same value ({@code Receivers.onJob}), so a misspelt code or a payload of another type cannot
 * differ between the two ends. The payload is the value as JSON, exactly as {@link
 * DispatchJob.Builder#jsonPayload} writes it, and the job, and so the outbox row, is the one {@link
 * DispatchJob#builder} writes for the same code, target, payload and options. A job whose code is
 * built at run time, whose payload is not JSON, or that is received by a pattern, uses {@link
 * DispatchJob#builder} and the string handlers instead.
 *
 * <p>Java has no zero value of a record's type that could be mistaken for a declaration, so there is
 * no "zero job type": a {@code JobType} is always one {@link #of} accepted.
 *
 * @param <T> the payload type
 * @param code {@code application:name...}, at most 255 characters (see {@link #of})
 * @param payloadType the payload's class
 */
public record JobType<T>(String code, Class<T> payloadType) {

  /** The longest code, as the builder's. */
  static final int CODE_MAX = DispatchJob.TEXT_MAX;

  /**
   * What a job type's code looks like: the application's segment, then one or more segments of
   * {@code [A-Za-z0-9._-]}, separated by {@code :}. The seroni Error Prone check {@code
   * ConstantIdentifier} applies the same rule to a literal given to {@link #of}.
   */
  public static final Pattern CODE_PATTERN =
      Pattern.compile("(?=.{1," + CODE_MAX + "}$)[a-z][a-z0-9-]*(:[A-Za-z0-9._-]+)+");

  private static final ObjectMapper MAPPER = Json.newMapper();

  /**
   * Checks the code (use {@link #of} to declare).
   *
   * @throws IllegalArgumentException when the code breaks the rule of {@link #of}
   */
  public JobType {
    Objects.requireNonNull(payloadType, "payloadType");
    if (!CODE_PATTERN.matcher(code).matches()) {
      throw new IllegalArgumentException(
          "invalid job type code \""
              + code
              + "\": it must be {application}:{name}, the application [a-z][a-z0-9-]* and then one"
              + " or more segments of [A-Za-z0-9._-] separated by ':', at most "
              + CODE_MAX
              + " characters");
    }
  }

  /**
   * Declares a job type, checking its code: {@code {application}:{name}}, the application {@code
   * [a-z][a-z0-9-]*} and then one or more segments of {@code [A-Za-z0-9._-]} separated by {@code
   * :}, at most 255 characters. That is a code {@link DispatchJob#builder} accepts and an exact
   * code a receiver can register, never a pattern. Declare it as a constant next to the payload
   * type; the Error Prone check reports a bad literal when the code is compiled.
   *
   * @param <T> the payload type
   * @param code the job's code
   * @param payloadType the payload's class
   * @return the job type
   * @throws IllegalArgumentException when the code is refused
   */
  public static <T> JobType<T> of(String code, Class<T> payloadType) {
    return new JobType<>(code, payloadType);
  }

  /**
   * Starts a job of this type: its code, the payload as JSON (as {@link
   * DispatchJob.Builder#jsonPayload} writes it) and the builder's defaults. Give the options as on
   * {@link DispatchJob#builder}; {@code payload} and {@code jsonPayload} are refused on the result
   * (the payload is the argument), and {@code build()} checks every rule as it does there.
   *
   * @param targetUrl where the platform delivers the job
   * @param payload the payload, not null
   * @return a builder with the payload set and locked
   * @throws NullPointerException when the payload is null
   */
  public DispatchJob.Builder builder(URI targetUrl, T payload) {
    Objects.requireNonNull(payload, "payload");
    return DispatchJob.builder(code, targetUrl).jsonPayload(payload).lockPayload(code);
  }

  /**
   * Decodes a delivery's data into the payload type, with the mapper that writes payloads.
   *
   * @param data the delivered data
   * @return the payload
   * @throws IllegalArgumentException when the data is null (JSON {@code null}) or does not decode
   *     into the payload type
   */
  public T decode(JsonNode data) {
    T value;
    try {
      value = MAPPER.treeToValue(data, payloadType);
    } catch (JacksonException e) {
      throw new IllegalArgumentException(
          "the data does not decode into " + payloadType.getName(), e);
    }
    if (value == null) {
      throw new IllegalArgumentException("the data does not decode into " + payloadType.getName());
    }
    return value;
  }
}
