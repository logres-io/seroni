package io.logres.seroni.usecase;

import org.jspecify.annotations.Nullable;

/**
 * One row of {@code outbox_messages} that a framework module writes as a plan step ({@link
 * ModuleStep#item}) or outside a use case ({@link OutboxWriter#writeItem}): its type, its id and
 * its payload, the batch item exactly as the platform's endpoint reads it (write-path contract
 * section 7, amendments 2026-12-04). The row has no message group; its {@code client_id} is the
 * {@code Context}'s client. An application never makes one: it calls the module that owns the type
 * (metering's {@code Meters.record}, mail's {@code Mails.mail}).
 *
 * <p>The record holds what it is given; whether it may be written is decided when it is written
 * ({@link #problem}): an id of 1 to 26 characters and a payload that is not empty.
 *
 * @param type the row type, from the closed set
 * @param id the row id, 1 to 26 characters (the column is {@code VARCHAR(26)})
 * @param payload the batch item, written unchanged
 */
public record OutboxItem(Type type, String id, String payload) {

  /** The longest row id ({@code outbox_messages.id} is {@code VARCHAR(26)}). */
  public static final int MAX_ID = 26;

  /** The item types a module may write. The set is closed. */
  public enum Type {
    /** A usage record (metering contract section 4), delivered to {@code POST /api/usage/batch}. */
    USAGE,
    /** An outbound mail (mail contract section 5), delivered to {@code POST /api/mail/batch}. */
    MAIL
  }

  /**
   * What is wrong with the item, or null when it may be written: an id of 1 to {@link #MAX_ID}
   * characters and a payload. (Java's type is an enum, so the type cannot be outside the set.)
   *
   * @return the problem, described without the payload, or null
   */
  public @Nullable String problem() {
    if (id.isEmpty() || id.length() > MAX_ID) {
      return "an outbox item id is 1 to " + MAX_ID + " characters, not " + id.length();
    }
    if (payload.isEmpty()) {
      return "an outbox item without a payload";
    }
    return null;
  }
}
