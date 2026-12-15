package io.logres.seroni.flowcatalyst;

import java.util.List;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;

/**
 * One of the platform's mail outcome events, decoded (mail contract section 9): {@link Sent}, {@link
 * Delivered}, {@link Bounced}, {@link Complained}, {@link Dropped}, {@link TypePaused} or {@link
 * TypeResumed}. Received on a named dispatch endpoint with {@link MailOutcomes#module}.
 *
 * <p>A delivery outcome carries the recipient's address in clear (mail contract ruling 9). It is
 * personal data: do not log it.
 */
public sealed interface MailOutcome {

  /** The provider accepted the delivery. */
  String SENT = "platform:mail:delivery:sent";

  /** The provider reported the delivery delivered. */
  String DELIVERED = "platform:mail:delivery:delivered";

  /** The delivery bounced. */
  String BOUNCED = "platform:mail:delivery:bounced";

  /** The recipient marked the mail as spam. */
  String COMPLAINED = "platform:mail:delivery:complained";

  /** The platform did not send the delivery. */
  String DROPPED = "platform:mail:delivery:dropped";

  /** A type was paused. */
  String TYPE_PAUSED = "platform:mail:type:paused";

  /** A paused type was resumed. */
  String TYPE_RESUMED = "platform:mail:type:resumed";

  /** The dispatch pattern of every mail outcome event. */
  String PATTERN = "platform:mail:*";

  /** The outcome event types, in the contract's order: the event types of the subscription. */
  List<String> EVENT_TYPES = List.of(SENT, DELIVERED, BOUNCED, COMPLAINED, DROPPED, TYPE_PAUSED, TYPE_RESUMED);

  /**
   * The outcome's event type.
   *
   * @return one of the constants of this interface
   */
  String eventType();

  /** Why the platform dropped a delivery (mail contract section 7). */
  enum DropReason {
    /** The same recipient, subject and bodies were sent within the type's repeat window. */
    REPEAT,
    /** The address is on the client's suppression list. */
    SUPPRESSED,
    /** The recipient's limit was reached. */
    RECIPIENT_LIMITED,
    /** A limit of the application, the client or the type was reached. */
    LIMITED,
    /** The application or client is in the sandbox. */
    SANDBOXED,
    /** The mail's expiresAt passed before it was sent. */
    EXPIRED
  }

  /**
   * What every delivery outcome carries.
   *
   * @param messageId the id the framework wrote the {@code MAIL} row with
   * @param type the message type's code
   * @param reference the message's reference, or null
   * @param clientCode the mail's client, or null for one written in the platform's context
   * @param recipient the recipient's address, in clear: never log it
   */
  record Delivery(String messageId, String type, @Nullable String reference, @Nullable String clientCode, String recipient) {}

  /**
   * The provider accepted the delivery.
   *
   * @param delivery what the delivery is
   */
  record Sent(Delivery delivery) implements MailOutcome {
    @Override
    public String eventType() {
      return SENT;
    }
  }

  /**
   * The provider reported the delivery delivered.
   *
   * @param delivery what the delivery is
   */
  record Delivered(Delivery delivery) implements MailOutcome {
    @Override
    public String eventType() {
      return DELIVERED;
    }
  }

  /**
   * The delivery bounced; a permanent bounce puts the address on the client's suppression list.
   *
   * @param delivery what the delivery is
   * @param permanent true for a hard bounce
   */
  record Bounced(Delivery delivery, boolean permanent) implements MailOutcome {
    @Override
    public String eventType() {
      return BOUNCED;
    }
  }

  /**
   * The recipient marked the mail as spam; the address is suppressed.
   *
   * @param delivery what the delivery is
   */
  record Complained(Delivery delivery) implements MailOutcome {
    @Override
    public String eventType() {
      return COMPLAINED;
    }
  }

  /**
   * The platform did not send the delivery.
   *
   * @param delivery what the delivery is
   * @param reason why, as the platform wrote it: one of {@link DropReason} today; a reason a later
   *     platform adds is kept as text rather than refused
   */
  record Dropped(Delivery delivery, String reason) implements MailOutcome {
    @Override
    public String eventType() {
      return DROPPED;
    }

    /**
     * The reason, when it is one this version knows.
     *
     * @return the reason, or empty
     */
    public Optional<DropReason> knownReason() {
      for (DropReason r : DropReason.values()) {
        if (r.name().equals(reason)) {
          return Optional.of(r);
        }
      }
      return Optional.empty();
    }
  }

  /**
   * The type was paused (by an operator, or for a surge of deliveries for a client); its deliveries
   * are held until it is resumed, or expire.
   *
   * @param type the message type's code
   * @param clientCode the client it was paused for, or null for every client
   */
  record TypePaused(String type, @Nullable String clientCode) implements MailOutcome {
    @Override
    public String eventType() {
      return TYPE_PAUSED;
    }
  }

  /**
   * A paused type was resumed.
   *
   * @param type the message type's code
   * @param clientCode the client it was resumed for, or null for every client
   */
  record TypeResumed(String type, @Nullable String clientCode) implements MailOutcome {
    @Override
    public String eventType() {
      return TYPE_RESUMED;
    }
  }

  /**
   * Decodes the data of a mail outcome event.
   *
   * @param eventType the delivery's event type
   * @param data the event's data
   * @return the outcome, or empty for an event type this version does not know
   * @throws IllegalArgumentException when the data does not decode into the outcome
   */
  static Optional<MailOutcome> decode(String eventType, JsonNode data) {
    return Optional.ofNullable(
        switch (eventType) {
          case SENT -> new Sent(delivery(data));
          case DELIVERED -> new Delivered(delivery(data));
          case BOUNCED -> new Bounced(delivery(data), bool(data, "permanent"));
          case COMPLAINED -> new Complained(delivery(data));
          case DROPPED -> new Dropped(delivery(data), required(data, "reason"));
          case TYPE_PAUSED -> new TypePaused(required(data, "type"), optional(data, "clientCode"));
          case TYPE_RESUMED -> new TypeResumed(required(data, "type"), optional(data, "clientCode"));
          default -> null;
        });
  }

  private static Delivery delivery(JsonNode data) {
    return new Delivery(
        required(data, "messageId"), required(data, "type"), optional(data, "reference"), optional(data, "clientCode"), required(data, "recipient"));
  }

  private static String required(JsonNode data, String field) {
    JsonNode v = data.get(field);
    if (v == null || !v.isString()) {
      throw new IllegalArgumentException("the mail outcome has no string '" + field + "'");
    }
    return v.asString();
  }

  private static @Nullable String optional(JsonNode data, String field) {
    JsonNode v = data.get(field);
    if (v == null || v.isNull()) {
      return null;
    }
    if (!v.isString()) {
      throw new IllegalArgumentException("the mail outcome's '" + field + "' is not a string");
    }
    String s = v.asString();
    return s.isEmpty() ? null : s;
  }

  private static boolean bool(JsonNode data, String field) {
    JsonNode v = data.get(field);
    if (v == null || v.isNull()) {
      return false;
    }
    if (!v.isBoolean()) {
      throw new IllegalArgumentException("the mail outcome's '" + field + "' is not a boolean");
    }
    return v.asBoolean();
  }
}
