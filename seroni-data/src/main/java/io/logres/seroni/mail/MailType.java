package io.logres.seroni.mail;

import java.time.Duration;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * A declared message type (mail contract section 2): {@code {application}:{subdomain}:{aggregate}:{message}},
 * the grammar of an event type code, whose first segment is the application's code. Make it once, as a
 * constant, and give it to {@code MailModule.builder().type(...)}: a message of a type that was not
 * given there is refused ({@link InvalidMessageException#TYPE_NOT_DECLARED}). A malformed type is a
 * start-up problem of the module.
 *
 * <pre>{@code
 * static final MailType INVOICE_ISSUED =
 *     MailType.of("orders:billing:invoice:issued", "Invoice issued", "Sent to the customer when an invoice is issued.")
 *         .withRepeatWindow(Duration.ofHours(1));
 * }</pre>
 *
 * <p>A type is identified by the value made here, not by its code (as Go's pointer): two types made
 * with one code are two types, and the module refuses both together.
 */
public final class MailType {

  /** The repeat window a type has unless it sets one. */
  public static final Duration DEFAULT_REPEAT_WINDOW = Duration.ofMinutes(10);

  /** The longest repeat window. */
  public static final Duration MAX_REPEAT_WINDOW = Duration.ofHours(24);

  private final String code;
  private final String name;
  private final String description;
  private final Duration repeatWindow;
  private final AtomicBoolean declared = new AtomicBoolean();

  private MailType(String code, String name, String description, Duration repeatWindow) {
    this.code = code;
    this.name = name;
    this.description = description;
    this.repeatWindow = repeatWindow;
  }

  /**
   * A message type with the default repeat window of 10 minutes.
   *
   * @param code {@code {application}:{subdomain}:{aggregate}:{message}}
   * @param name the name shown on the operator's pages
   * @param description the description shown on the operator's pages; may be empty
   * @return the type
   */
  public static MailType of(String code, String name, String description) {
    return new MailType(code, name, description, DEFAULT_REPEAT_WINDOW);
  }

  /**
   * This type with another repeat window (mail contract section 7.3): a delivery whose recipient,
   * subject and bodies were sent within it is dropped by the platform as {@code REPEAT}. Zero turns
   * the protection off (a sign-in code may legitimately repeat); at most 24 hours. It is the default
   * the platform starts from: an operator may change it there, and a later sync does not undo that.
   * Call it where the constant is made: the result is a new type.
   *
   * @param window 0 to 24 hours
   * @return a new type with the window
   */
  public MailType withRepeatWindow(Duration window) {
    return new MailType(code, name, description, window);
  }

  /**
   * The code.
   *
   * @return {@code {application}:{subdomain}:{aggregate}:{message}}
   */
  public String code() {
    return code;
  }

  /**
   * The name shown on the operator's pages.
   *
   * @return the name
   */
  public String name() {
    return name;
  }

  /**
   * The description shown on the operator's pages.
   *
   * @return the description, possibly empty
   */
  public String description() {
    return description;
  }

  /**
   * The declared repeat window.
   *
   * @return the window
   */
  public Duration repeatWindow() {
    return repeatWindow;
  }

  /** Marks the type declared: the module's builder calls it. */
  void markDeclared() {
    declared.set(true);
  }

  /** Whether the type was given to a module's builder. */
  boolean isDeclared() {
    return declared.get();
  }

  @Override
  public String toString() {
    return "MailType[" + code + "]";
  }
}
