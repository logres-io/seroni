package io.logres.seroni.usecase;

import io.logres.seroni.core.Ids;
import java.net.URI;
import java.time.Instant;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;

/**
 * A dispatch job a plan writes to the outbox (write-path contract, section 7a). The platform's
 * outbox processor sends it to {@code POST /api/dispatch-jobs/batch}; the platform then delivers
 * {@link #payload()} to {@link #targetUrl()}.
 *
 * <p>Every rule the platform would enforce by refusing the whole batch is checked here, when the
 * job is built, so a job that could never be accepted is never written.
 *
 * <pre>{@code
 * DispatchJob job =
 *     DispatchJob.builder("orders:billing:export-invoice", URI.create("https://billing.example.com/export"))
 *         .jsonPayload(Map.of("invoiceId", invoice.id().value()))
 *         .messageGroup("invoice:" + invoice.id().value())
 *         .build();
 * return Plan.save(invoice, repository, event).andDispatch(job);
 * }</pre>
 *
 * @param id the job id (a TSID), or null to have the writer generate one
 * @param kind the platform's job kind
 * @param code {@code application:rest}
 * @param source where the job comes from
 * @param subject what it is about, or null
 * @param targetUrl where the platform delivers it
 * @param payload the body delivered
 * @param payloadContentType its content type
 * @param dataOnly true to deliver the payload alone, false to wrap it in the platform's envelope
 * @param externalId the application's own reference, or null
 * @param eventId the platform id of a related event, or null
 * @param platformClientId the platform's id of the client, or null
 * @param subscriptionId the platform's subscription id, or null
 * @param serviceAccountId the platform's service account id, or null
 * @param dispatchPoolId the platform's dispatch pool id, or null
 * @param messageGroup the ordering group, or null
 * @param mode the group's delivery mode, or null for the platform default
 * @param sequence order within the group (1 or more), or null for the platform default
 * @param timeoutSeconds delivery timeout (1 or more), or null for the platform default
 * @param maxRetries retries (1 or more), or null for the platform default
 * @param metadata string pairs, in insertion order
 * @param queue the platform queue, or null
 * @param descriptor a short label, or null
 * @param connectionId the platform's id of the connection the job is delivered through, or null
 * @param idempotencyKey makes the create idempotent on the platform, or null
 * @param scheduledFor the platform does not deliver the job before this instant, or null to deliver
 *     it at once (a durable timer)
 * @param expiresAt the platform does not deliver the job after this instant, or null for no bound
 * @param dispatchPoolCode portable dispatch pool code (mutually exclusive with dispatchPoolId), or null
 * @param connectionCode portable connection code (mutually exclusive with connectionId), or null
 */
public record DispatchJob(
    @Nullable String id,
    Kind kind,
    String code,
    String source,
    @Nullable String subject,
    URI targetUrl,
    String payload,
    String payloadContentType,
    boolean dataOnly,
    @Nullable String externalId,
    @Nullable String eventId,
    @Nullable String platformClientId,
    @Nullable String subscriptionId,
    @Nullable String serviceAccountId,
    @Nullable String dispatchPoolId,
    @Nullable String messageGroup,
    @Nullable Mode mode,
    @Nullable Integer sequence,
    @Nullable Integer timeoutSeconds,
    @Nullable Integer maxRetries,
    Map<String, String> metadata,
    @Nullable Queue queue,
    @Nullable String descriptor,
    @Nullable String connectionId,
    @Nullable String idempotencyKey,
    @Nullable Instant scheduledFor,
    @Nullable Instant expiresAt,
    @Nullable String dispatchPoolCode,
    @Nullable String connectionCode) {

  /** The platform's job kinds. */
  public enum Kind {
    /** Fanned out from an event (the platform's default). */
    EVENT,
    /** Created by an application for its own work (the framework's default). */
    TASK
  }

  /** How a message group behaves when a delivery fails. */
  public enum Mode {
    /** No ordering. */
    IMMEDIATE,
    /** Continue with the next job of the group after a failure (the platform's default). */
    NEXT_ON_ERROR,
    /** Hold the group until the failed job succeeds. */
    BLOCK_ON_ERROR
  }

  /** The platform's dispatch queues. */
  public enum Queue {
    /** The normal queue. */
    DEFAULT,
    /** Delivered ahead of the normal queue. */
    HIGH_PRIORITY
  }

  /** The largest {@code VARCHAR} the platform's text columns hold. */
  static final int TEXT_MAX = 255;

  /** The most metadata pairs a job may carry. */
  static final int METADATA_MAX = 100;

  /** The longest idempotency key the platform keeps, in UTF-8 bytes. */
  static final int IDEMPOTENCY_KEY_MAX = 100;

  private static final Pattern CODE = Pattern.compile("[a-z][a-z0-9-]*:\\S.*");
  private static final Pattern PLATFORM_ID = Pattern.compile("[0-9A-Za-z_-]{1,17}");

  /** The error for a job id that is not a canonical TSID; shared with Go, Rust and TypeScript. */
  static final String ID_NOT_TSID =
      "id must be a TSID (13 upper-case Crockford base-32 characters, as the framework's TSID"
          + " generator makes them): the platform reads the job's creation time from it and treats"
          + " a repeated id as the same job";

  /** Validates every field against the platform's rules. */
  public DispatchJob {
    if (code.length() > TEXT_MAX || !CODE.matcher(code).matches()) {
      throw new IllegalArgumentException(
          "dispatch job code must be {application}:{rest} (application [a-z][a-z0-9-]*), at most "
              + TEXT_MAX
              + " characters: "
              + code);
    }
    checkTarget(targetUrl);
    text("source", source);
    optionalText("subject", subject);
    optionalText("externalId", externalId);
    optionalText("messageGroup", messageGroup);
    optionalText("descriptor", descriptor);
    if (payloadContentType.isBlank() || payloadContentType.length() > 100) {
      throw new IllegalArgumentException("payloadContentType must be 1 to 100 characters");
    }
    if (id != null && !canonicalTsid(id)) {
      throw new IllegalArgumentException(ID_NOT_TSID);
    }
    platformId("eventId", eventId);
    platformId("platformClientId", platformClientId);
    platformId("subscriptionId", subscriptionId);
    platformId("serviceAccountId", serviceAccountId);
    platformId("dispatchPoolId", dispatchPoolId);
    platformId("connectionId", connectionId);
    if (idempotencyKey != null
        && (idempotencyKey.isBlank()
            || idempotencyKey.getBytes(java.nio.charset.StandardCharsets.UTF_8).length
                > IDEMPOTENCY_KEY_MAX)) {
      throw new IllegalArgumentException(
          "idempotencyKey must not be blank and at most " + IDEMPOTENCY_KEY_MAX + " bytes (UTF-8)");
    }
    if (scheduledFor != null && expiresAt != null && !expiresAt.isAfter(scheduledFor)) {
      throw new IllegalArgumentException("expiresAt must be after scheduledFor");
    }
    optionalCode("dispatchPoolCode", dispatchPoolCode);
    optionalCode("connectionCode", connectionCode);
    if (dispatchPoolId != null && dispatchPoolCode != null) {
      throw new IllegalArgumentException(
          "dispatchPoolId and dispatchPoolCode are mutually exclusive");
    }
    if (connectionId != null && connectionCode != null) {
      throw new IllegalArgumentException("connectionId and connectionCode are mutually exclusive");
    }
    positive("sequence", sequence);
    positive("timeoutSeconds", timeoutSeconds);
    positive("maxRetries", maxRetries);
    if (metadata.size() > METADATA_MAX) {
      throw new IllegalArgumentException("at most " + METADATA_MAX + " metadata entries");
    }
    for (Map.Entry<String, String> e : metadata.entrySet()) {
      if (e.getKey().isBlank()) {
        throw new IllegalArgumentException("metadata keys must not be blank");
      }
    }
    metadata = Collections.unmodifiableMap(new LinkedHashMap<>(metadata));
  }

  /**
   * Starts a job.
   *
   * @param code {@code application:rest}, for example {@code orders:billing:export-invoice}
   * @param targetUrl where the platform delivers it
   * @return a builder with the defaults of section 7a
   */
  public static Builder builder(String code, URI targetUrl) {
    return new Builder(code, targetUrl);
  }

  private static void checkTarget(URI url) {
    String scheme = url.getScheme();
    if (!url.isAbsolute()
        || scheme == null
        || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))
        || url.getHost() == null
        || url.getHost().isEmpty()
        || url.getRawUserInfo() != null) {
      throw new IllegalArgumentException(
          "dispatch job targetUrl must be an absolute http(s) URL with a host and no user info");
    }
  }

  private static void text(String field, String value) {
    if (value.isBlank() || value.length() > TEXT_MAX) {
      throw new IllegalArgumentException(field + " must be 1 to " + TEXT_MAX + " characters");
    }
  }

  private static void optionalText(String field, @Nullable String value) {
    if (value != null) {
      text(field, value);
    }
  }

  private static void optionalCode(String field, @Nullable String value) {
    if (value != null && (value.isBlank() || value.length() > 100)) {
      throw new IllegalArgumentException(field + " must be 1 to 100 non-blank characters");
    }
  }

  /**
   * Whether a text is a TSID as {@link Ids#generate()} makes one: it decodes, it is upper case, and
   * its first character is at most {@code 7} (a non-negative value; {@code 8000000000000} decodes
   * but is not canonical).
   */
  private static boolean canonicalTsid(String text) {
    return Ids.isValid(text)
        && text.charAt(0) <= '7'
        && text.equals(text.toUpperCase(Locale.ROOT));
  }

  private static void platformId(String field, @Nullable String value) {
    if (value != null && !PLATFORM_ID.matcher(value).matches()) {
      throw new IllegalArgumentException(field + " must match [0-9A-Za-z_-]{1,17}");
    }
  }

  private static void positive(String field, @Nullable Integer value) {
    if (value != null && value < 1) {
      throw new IllegalArgumentException(
          field + " must be at least 1 (the platform turns 0 into its default)");
    }
  }

  /** Builds a {@link DispatchJob}; {@link #build()} validates. */
  public static final class Builder {
    private static final tools.jackson.databind.ObjectMapper MAPPER = Json.newMapper();

    private @Nullable String id;
    private Kind kind = Kind.TASK;
    private final String code;
    private @Nullable String source;
    private @Nullable String subject;
    private final URI targetUrl;
    private String payload = "{}";
    private String payloadContentType = "application/json";
    private boolean dataOnly;
    private @Nullable String externalId;
    private @Nullable String eventId;
    private @Nullable String platformClientId;
    private @Nullable String subscriptionId;
    private @Nullable String serviceAccountId;
    private @Nullable String dispatchPoolId;
    private @Nullable String messageGroup;
    private @Nullable Mode mode;
    private @Nullable Integer sequence;
    private @Nullable Integer timeoutSeconds;
    private @Nullable Integer maxRetries;
    private final Map<String, String> metadata = new LinkedHashMap<>();
    private @Nullable Queue queue;
    private @Nullable String descriptor;
    private @Nullable String connectionId;
    private @Nullable String idempotencyKey;
    private @Nullable Instant scheduledFor;
    private @Nullable Instant expiresAt;
    private @Nullable String dispatchPoolCode;
    private @Nullable String connectionCode;
    private @Nullable String payloadLockedBy;

    private Builder(String code, URI targetUrl) {
      this.code = code;
      this.targetUrl = targetUrl;
    }

    /**
     * Sets the job id instead of letting the writer generate one. Leave it unset and the framework
     * makes one. Set it only when the application must know the id before commit, for example to
     * store it on its own record, and then generate it with the framework's TSID generator
     * ({@link Ids#generate()}, from {@code Boot.ids()}). The platform reads the job's creation time
     * from the id and treats a repeated id as the same job, so a batch sent again creates nothing new.
     *
     * @param value a TSID: 13 upper-case Crockford base-32 characters, first at most {@code 7}
     * @return this builder
     */
    public Builder id(String value) {
      this.id = value;
      return this;
    }

    /**
     * Sets the kind; the default is {@link Kind#TASK}.
     *
     * @param value the kind
     * @return this builder
     */
    public Builder kind(Kind value) {
      this.kind = value;
      return this;
    }

    /**
     * Sets the source; the default is the code's application segment.
     *
     * @param value at most 255 characters
     * @return this builder
     */
    public Builder source(String value) {
      this.source = value;
      return this;
    }

    /**
     * Sets the subject.
     *
     * @param value at most 255 characters
     * @return this builder
     */
    public Builder subject(String value) {
      this.subject = value;
      return this;
    }

    /**
     * Sets the payload as text with its content type.
     *
     * @param text the body delivered
     * @param contentType its content type, at most 100 characters
     * @return this builder
     */
    public Builder payload(String text, String contentType) {
      requirePayloadOpen("payload");
      this.payload = text;
      this.payloadContentType = contentType;
      return this;
    }

    /**
     * Sets the payload to a value serialised with the framework's Jackson mapper, content type
     * {@code application/json}.
     *
     * @param value a record, map, list or scalar
     * @return this builder
     */
    public Builder jsonPayload(Object value) {
      requirePayloadOpen("jsonPayload");
      this.payload = MAPPER.writeValueAsString(value);
      this.payloadContentType = "application/json";
      return this;
    }

    /**
     * Delivers the payload alone instead of inside the platform's envelope.
     *
     * @param value true for the payload alone; the default is false
     * @return this builder
     */
    public Builder dataOnly(boolean value) {
      this.dataOnly = value;
      return this;
    }

    /**
     * Sets the application's own reference.
     *
     * @param value at most 255 characters
     * @return this builder
     */
    public Builder externalId(String value) {
      this.externalId = value;
      return this;
    }

    /**
     * Sets the platform id of a related event.
     *
     * @param value a platform id
     * @return this builder
     */
    public Builder eventId(String value) {
      this.eventId = value;
      return this;
    }

    /**
     * Sets the platform's id of the client the job belongs to (written as {@code clientId}). Not
     * the framework's {@code ClientId}, which holds the client's code. Without it the writer sends
     * the context's client as {@code clientCode} (unless the context is {@code ClientId.PLATFORM}),
     * which the platform resolves; with it, no {@code clientCode} is written and this id wins.
     *
     * @param value a platform id
     * @return this builder
     */
    public Builder platformClientId(String value) {
      this.platformClientId = value;
      return this;
    }

    /**
     * Sets the platform's subscription id.
     *
     * @param value a platform id
     * @return this builder
     */
    public Builder subscriptionId(String value) {
      this.subscriptionId = value;
      return this;
    }

    /**
     * Sets the platform's service account id.
     *
     * @param value a platform id
     * @return this builder
     */
    public Builder serviceAccountId(String value) {
      this.serviceAccountId = value;
      return this;
    }

    /**
     * Sets the platform's dispatch pool id.
     *
     * @param value a platform id
     * @return this builder
     */
    public Builder dispatchPoolId(String value) {
      this.dispatchPoolId = value;
      return this;
    }

    /**
     * Sets the ordering group; also the outbox row's {@code message_group}.
     *
     * @param value at most 255 characters
     * @return this builder
     */
    public Builder messageGroup(String value) {
      this.messageGroup = value;
      return this;
    }

    /**
     * Sets the group's delivery mode.
     *
     * @param value the mode
     * @return this builder
     */
    public Builder mode(Mode value) {
      this.mode = value;
      return this;
    }

    /**
     * Sets the order within the group.
     *
     * @param value 1 or more
     * @return this builder
     */
    public Builder sequence(int value) {
      this.sequence = value;
      return this;
    }

    /**
     * Sets the delivery timeout.
     *
     * @param seconds 1 or more
     * @return this builder
     */
    public Builder timeoutSeconds(int seconds) {
      this.timeoutSeconds = seconds;
      return this;
    }

    /**
     * Sets the number of retries.
     *
     * @param value 1 or more
     * @return this builder
     */
    public Builder maxRetries(int value) {
      this.maxRetries = value;
      return this;
    }

    /**
     * Adds a metadata pair; a second value for one key replaces the first.
     *
     * @param key not blank
     * @param value the value
     * @return this builder
     */
    public Builder metadata(String key, String value) {
      this.metadata.put(key, value);
      return this;
    }

    /**
     * Sets the platform queue.
     *
     * @param value the queue
     * @return this builder
     */
    public Builder queue(Queue value) {
      this.queue = value;
      return this;
    }

    /**
     * Sets a short label.
     *
     * @param value at most 255 characters
     * @return this builder
     */
    public Builder descriptor(String value) {
      this.descriptor = value;
      return this;
    }

    /**
     * Names the connection the job is delivered through (the platform's id). Pausing the connection
     * holds the job, and for a job with no subscription the connection's service account signs the
     * delivery. Without one, the platform signs with the oldest active service account of the
     * application named by the code's first segment. The platform refuses the whole batch when the
     * connection does not exist, is outside the job's client and application, or is not the
     * subscription's own connection.
     *
     * @param value a platform id
     * @return this builder
     */
    public Builder connectionId(String value) {
      this.connectionId = value;
      return this;
    }

    /**
     * Makes the create idempotent: the first job to name a key within its application (the code's
     * first segment) and client is created, and a later one naming the same key creates nothing (the
     * platform answers with the first job's id). The platform keeps keys for 7 days. Set explicitly
     * only; it is never derived from {@link #externalId}, because two jobs that share a reference
     * must not silently merge.
     *
     * @param value not blank, at most 100 bytes (UTF-8)
     * @return this builder
     */
    public Builder idempotencyKey(String value) {
      this.idempotencyKey = value;
      return this;
    }

    /**
     * Delays the job: the platform does not deliver it before this instant. This is the framework's
     * durable timer: a deadline, a reminder or a process manager's timeout is a job to the
     * application's own receiver, written in the use case's transaction and scheduled for the
     * instant it is due. Take the instant from the injected {@code InstantSource}, never the wall
     * clock; one in the past is deliverable at once. A timer cannot be taken back: the handler
     * decides from the state it finds (and answers {@code Ack} when there is nothing left to do),
     * and {@link #idempotencyKey} keeps a use case that runs twice from setting it twice.
     *
     * @param value the instant the job is due; not null
     * @return this builder
     * @throws IllegalArgumentException when the value is null
     */
    public Builder scheduledFor(Instant value) {
      this.scheduledFor = instant("scheduledFor", value);
      return this;
    }

    /**
     * Bounds the job: the platform does not deliver it after this instant, and a job still
     * undelivered then becomes {@code EXPIRED}. Use it when a late delivery is worse than none.
     * With {@link #scheduledFor} it must be after it ({@link #build()} refuses it otherwise).
     *
     * @param value the last instant the job may be delivered at; not null
     * @return this builder
     * @throws IllegalArgumentException when the value is null
     */
    public Builder expiresAt(Instant value) {
      this.expiresAt = instant("expiresAt", value);
      return this;
    }

    /**
     * Names the dispatch pool by its portable code instead of a platform id (write-path contract
     * section 7a). Mutually exclusive with {@link #dispatchPoolId}.
     *
     * @param value non-blank code, 1 to 100 characters
     * @return this builder
     */
    public Builder dispatchPoolCode(String value) {
      this.dispatchPoolCode = value;
      return this;
    }

    /**
     * Names the connection by its portable code instead of a platform id (write-path contract
     * section 7a). Mutually exclusive with {@link #connectionId}.
     *
     * @param value non-blank code, 1 to 100 characters
     * @return this builder
     */
    public Builder connectionCode(String value) {
      this.connectionCode = value;
      return this;
    }

    /** Makes the payload final: a job type's builder, whose payload is its argument. */
    Builder lockPayload(String jobTypeCode) {
      this.payloadLockedBy = jobTypeCode;
      return this;
    }

    private void requirePayloadOpen(String method) {
      String lockedBy = payloadLockedBy;
      if (lockedBy != null) {
        throw new IllegalStateException(
            "job type "
                + lockedBy
                + ": "
                + method
                + " cannot be given to a job type's builder, whose payload is its argument");
      }
    }

    private static Instant instant(String field, @Nullable Instant value) {
      if (value == null) {
        throw new IllegalArgumentException(field + " must be an instant, not null");
      }
      return value;
    }

    /**
     * Builds and validates the job.
     *
     * @return the job
     * @throws IllegalArgumentException when a value breaks a rule of section 7a
     */
    public DispatchJob build() {
      String src = source;
      if (src == null) {
        int colon = code.indexOf(':');
        src = colon > 0 ? code.substring(0, colon) : code;
      }
      return new DispatchJob(
          id,
          kind,
          code,
          src,
          subject,
          targetUrl,
          payload,
          payloadContentType,
          dataOnly,
          externalId,
          eventId,
          platformClientId,
          subscriptionId,
          serviceAccountId,
          dispatchPoolId,
          messageGroup,
          mode,
          sequence,
          timeoutSeconds,
          maxRetries,
          metadata,
          queue,
          descriptor,
          connectionId,
          idempotencyKey,
          scheduledFor,
          expiresAt,
          dispatchPoolCode,
          connectionCode);
    }
  }
}
