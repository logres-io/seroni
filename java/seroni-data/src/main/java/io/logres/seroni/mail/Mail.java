package io.logres.seroni.mail;

import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.json.JsonMapper;

/**
 * A checked mail (mail contract section 3), made with {@link #builder}. Rendering happens before: the
 * HTML body from a JTE template with the recipient's language, the text body from a plain function.
 *
 * <pre>{@code
 * Mail m = Mail.builder(INVOICE_ISSUED)
 *     .to(Address.named(customer.email(), customer.name()))
 *     .subject(subject).text(text).html(html)
 *     .reference("invoice:" + invoice.id())
 *     .build();
 * return Plan.update(issued, invoice, repo).andStep(mails.mail(cx, m));
 * }</pre>
 *
 * <p>No attachments: a mail links to a route of the application, which checks the reader and
 * redirects to a fresh signed URL. A body that carries an S3 presigned URL is refused.
 */
public final class Mail {

  private static final JsonMapper JSON = JsonMapper.builder().build();

  static final int MAX_RECIPIENTS = 50;
  static final int MAX_ADDRESS_LENGTH = 254;
  static final int MAX_LOCAL_PART = 64;
  static final int MAX_NAME_LENGTH = 100;
  static final int MAX_SUBJECT_LENGTH = 255;
  static final int MAX_BODY_BYTES = 256 * 1024;
  static final int MAX_REFERENCE_LENGTH = 255;
  static final int MAX_IDEMPOTENCY_KEY_BYTES = 100;

  /** The query parameters of an S3 presigned URL (AWS signature version 4 and 2), lower case. */
  private static final List<String> PRESIGN_MARKS = List.of("x-amz-signature=", "x-amz-credential=", "awsaccesskeyid=");

  private final MailType type;
  private final List<Address> to;
  private final List<Address> cc;
  private final List<Address> bcc;
  private final @Nullable String sender;
  private final @Nullable String replyTo;
  private final String subject;
  private final @Nullable String text;
  private final @Nullable String html;
  private final @Nullable String reference;
  private final @Nullable String idempotencyKey;
  private final @Nullable Instant expiresAt;

  private Mail(Builder b) {
    this.type = b.type;
    this.to = List.copyOf(b.to);
    this.cc = List.copyOf(b.cc);
    this.bcc = List.copyOf(b.bcc);
    this.sender = b.sender;
    this.replyTo = b.replyTo;
    this.subject = b.subject == null ? "" : b.subject;
    this.text = b.text;
    this.html = b.html;
    this.reference = b.reference;
    this.idempotencyKey = b.idempotencyKey;
    this.expiresAt = b.expiresAt;
  }

  /**
   * A builder for a message of a declared type.
   *
   * @param type the message type, given to {@code MailModule.builder().type(...)}
   * @return the builder
   */
  public static Builder builder(MailType type) {
    return new Builder(type);
  }

  /**
   * The message type.
   *
   * @return the type
   */
  public MailType type() {
    return type;
  }

  /**
   * The To recipients.
   *
   * @return the recipients
   */
  public List<Address> to() {
    return to;
  }

  /**
   * The Cc recipients.
   *
   * @return the recipients, possibly none
   */
  public List<Address> cc() {
    return cc;
  }

  /**
   * The Bcc recipients.
   *
   * @return the recipients, possibly none
   */
  public List<Address> bcc() {
    return bcc;
  }

  /**
   * The number of recipients in To, Cc and Bcc.
   *
   * @return the count
   */
  public int recipients() {
    return to.size() + cc.size() + bcc.size();
  }

  /**
   * The sender identity's code; empty for the platform's default sender.
   *
   * @return the code
   */
  public Optional<String> sender() {
    return Optional.ofNullable(sender);
  }

  /**
   * The reply-to address.
   *
   * @return the address, or empty
   */
  public Optional<String> replyTo() {
    return Optional.ofNullable(replyTo);
  }

  /**
   * The subject.
   *
   * @return the subject
   */
  public String subject() {
    return subject;
  }

  /**
   * The plain-text body.
   *
   * @return the body, or empty
   */
  public Optional<String> text() {
    return Optional.ofNullable(text);
  }

  /**
   * The HTML body.
   *
   * @return the body, or empty
   */
  public Optional<String> html() {
    return Optional.ofNullable(html);
  }

  /**
   * What the mail is about.
   *
   * @return the reference, or empty
   */
  public Optional<String> reference() {
    return Optional.ofNullable(reference);
  }

  /**
   * The key the platform refuses a second message by.
   *
   * @return the key, or empty
   */
  public Optional<String> idempotencyKey() {
    return Optional.ofNullable(idempotencyKey);
  }

  /**
   * The instant after which the mail is not sent.
   *
   * @return the instant, or empty
   */
  public Optional<Instant> expiresAt() {
    return Optional.ofNullable(expiresAt);
  }

  /**
   * The batch item a {@code MAIL} row carries for this message with the id {@code id}, written for
   * the context's client (mail contract section 5): its members in the contract's order, each written
   * only when set except {@code id}, {@code type}, {@code to}, {@code subject} and {@code
   * correlationId}; {@code clientCode} unless the context is the platform's; {@code expiresAt} as
   * {@link Instant#toString()}. For tests that compare what the outbox holds.
   *
   * @param context who is acting, for which client
   * @param id the message id
   * @return the item, as JSON text
   */
  public String item(Context context, String id) {
    Map<String, Object> o = new LinkedHashMap<>();
    o.put("id", id);
    o.put("type", type.code());
    o.put("to", addresses(to));
    if (!cc.isEmpty()) {
      o.put("cc", addresses(cc));
    }
    if (!bcc.isEmpty()) {
      o.put("bcc", addresses(bcc));
    }
    putIfSet(o, "sender", sender);
    putIfSet(o, "replyTo", replyTo);
    o.put("subject", subject);
    putIfSet(o, "text", text);
    putIfSet(o, "html", html);
    putIfSet(o, "reference", reference);
    o.put("correlationId", context.correlationId().value());
    if (!context.client().equals(ClientId.PLATFORM)) {
      o.put("clientCode", context.client().value());
    }
    putIfSet(o, "idempotencyKey", idempotencyKey);
    Instant expires = expiresAt;
    if (expires != null) {
      o.put("expiresAt", expires.toString());
    }
    return JSON.writeValueAsString(o);
  }

  /** {@link #item} decoded, the argument of a {@link MailSender}. */
  tools.jackson.databind.JsonNode itemNode(Context context, String id) {
    return JSON.readTree(item(context, id));
  }

  private static void putIfSet(Map<String, Object> o, String key, @Nullable String value) {
    if (value != null && !value.isEmpty()) {
      o.put(key, value);
    }
  }

  private static List<Map<String, String>> addresses(List<Address> list) {
    List<Map<String, String>> out = new ArrayList<>(list.size());
    for (Address a : list) {
      Map<String, String> e = new LinkedHashMap<>();
      e.put("address", a.address());
      String name = a.name();
      if (name != null && !name.isEmpty()) {
        e.put("name", name);
      }
      out.add(e);
    }
    return out;
  }

  /** Sets the parts of a message; {@link #build} checks them. Not thread-safe. */
  public static final class Builder {

    private final MailType type;
    private final List<Address> to = new ArrayList<>();
    private final List<Address> cc = new ArrayList<>();
    private final List<Address> bcc = new ArrayList<>();
    private @Nullable String sender;
    private @Nullable String replyTo;
    private @Nullable String subject;
    private @Nullable String text;
    private @Nullable String html;
    private @Nullable String reference;
    private @Nullable String idempotencyKey;
    private @Nullable Instant expiresAt;
    private boolean expiresAtGiven;

    private Builder(MailType type) {
      this.type = type;
    }

    /**
     * Adds To recipients; a message needs at least one.
     *
     * @param addresses the recipients
     * @return this
     */
    public Builder to(Address... addresses) {
      to.addAll(List.of(addresses));
      return this;
    }

    /**
     * Adds Cc recipients.
     *
     * @param addresses the recipients
     * @return this
     */
    public Builder cc(Address... addresses) {
      cc.addAll(List.of(addresses));
      return this;
    }

    /**
     * Adds Bcc recipients.
     *
     * @param addresses the recipients
     * @return this
     */
    public Builder bcc(Address... addresses) {
      bcc.addAll(List.of(addresses));
      return this;
    }

    /**
     * Names a sender identity the platform holds, by its code ({@code [a-z][a-z0-9-]*}). Without it
     * the platform's default sender for the application and client sends the mail. An application
     * never writes a From address.
     *
     * @param code the sender identity's code
     * @return this
     */
    public Builder sender(String code) {
      this.sender = code;
      return this;
    }

    /**
     * Sets the reply-to address.
     *
     * @param address the address
     * @return this
     */
    public Builder replyTo(String address) {
      this.replyTo = address;
      return this;
    }

    /**
     * Sets the subject: 1 to 255 characters, no control character.
     *
     * @param subject the subject
     * @return this
     */
    public Builder subject(String subject) {
      this.subject = subject;
      return this;
    }

    /**
     * Sets the plain-text body.
     *
     * @param text the body
     * @return this
     */
    public Builder text(String text) {
      this.text = text;
      return this;
    }

    /**
     * Sets the HTML body, rendered by the application.
     *
     * @param html the body
     * @return this
     */
    public Builder html(String html) {
      this.html = html;
      return this;
    }

    /**
     * Says what the mail is about ({@code order:ord_0ABCDEFGH01}), 1 to 255 characters: the operator
     * searches by it and the outcome events carry it back.
     *
     * @param reference the reference
     * @return this
     */
    public Builder reference(String reference) {
      this.reference = reference;
      return this;
    }

    /**
     * Sets the key the platform refuses a second message by ({@code DUPLICATE}), within the
     * application and client, for 7 days: not blank, at most 100 bytes of UTF-8.
     *
     * @param key the key
     * @return this
     */
    public Builder idempotencyKey(String key) {
      this.idempotencyKey = key;
      return this;
    }

    /**
     * Sets the instant after which the mail is not sent (a sign-in code that arrives late is worse
     * than none). Take it from the injected clock. A null instant is refused when the message is built.
     *
     * @param instant the instant
     * @return this
     */
    public Builder expiresAt(@Nullable Instant instant) {
      this.expiresAt = instant;
      this.expiresAtGiven = true;
      return this;
    }

    /**
     * Checks the message (mail contract section 3) and builds it.
     *
     * @return the message
     * @throws InvalidMessageException for a type that was not declared, no To recipient, more than 50
     *     recipients, an address outside the contract's rule, a display name over 100 characters, a
     *     line break in the subject, a display name, an address or the reference, a subject that is
     *     empty or over 255 characters, no body, bodies over 256 KiB together, a body that is not
     *     UTF-8 or carries an S3 presigned URL, a malformed sender code, reference or idempotency key,
     *     or a null expiresAt
     */
    public Mail build() {
      check();
      return new Mail(this);
    }

    private void check() {
      if (!type.isDeclared()) {
        throw refuse(
            InvalidMessageException.TYPE_NOT_DECLARED,
            "the message type '" + type.code() + "' was not declared: give it to MailModule.builder().type(...)");
      }
      if (to.isEmpty()) {
        throw refuse(InvalidMessageException.NO_RECIPIENT, "a message needs at least one To recipient");
      }
      int n = to.size() + cc.size() + bcc.size();
      if (n > MAX_RECIPIENTS) {
        throw refuse(InvalidMessageException.TOO_MANY_RECIPIENTS, n + " recipients, more than " + MAX_RECIPIENTS);
      }
      checkRecipients("to", to);
      checkRecipients("cc", cc);
      checkRecipients("bcc", bcc);
      String s = sender;
      if (s != null && !isSenderCode(s)) {
        throw refuse(InvalidMessageException.INVALID_SENDER, "the sender code must match [a-z][a-z0-9-]*");
      }
      String r = replyTo;
      if (r != null) {
        checkAddress("replyTo", r);
      }
      checkSubject(subject);
      checkBodies(text, html);
      String ref = reference;
      if (ref != null) {
        checkReference(ref);
      }
      String key = idempotencyKey;
      if (key != null
          && (key.isBlank() || !validUtf16(key) || key.getBytes(StandardCharsets.UTF_8).length > MAX_IDEMPOTENCY_KEY_BYTES)) {
        throw refuse(
            InvalidMessageException.INVALID_IDEMPOTENCY_KEY,
            "the idempotency key must not be blank and is at most " + MAX_IDEMPOTENCY_KEY_BYTES + " bytes of UTF-8");
      }
      if (expiresAtGiven && expiresAt == null) {
        throw refuse(InvalidMessageException.INVALID_EXPIRES_AT, "expiresAt must be an instant, not null");
      }
    }
  }

  private static InvalidMessageException refuse(String reason, String message) {
    return new InvalidMessageException(reason, message);
  }

  private static boolean hasLineBreak(String s) {
    return s.indexOf('\r') >= 0 || s.indexOf('\n') >= 0;
  }

  private static boolean hasControl(String s) {
    return s.codePoints().anyMatch(Character::isISOControl);
  }

  /** Whether the text has no unpaired surrogate, so it encodes to UTF-8 as it is. */
  private static boolean validUtf16(String s) {
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (Character.isHighSurrogate(c)) {
        if (i + 1 >= s.length() || !Character.isLowSurrogate(s.charAt(i + 1))) {
          return false;
        }
        i++;
      } else if (Character.isLowSurrogate(c)) {
        return false;
      }
    }
    return true;
  }

  private static int characters(String s) {
    return s.codePointCount(0, s.length());
  }

  private static void checkRecipients(String field, List<Address> list) {
    for (int i = 0; i < list.size(); i++) {
      Address a = list.get(i);
      String where = field + "[" + i + "]";
      checkAddress(where, a.address());
      String name = a.name();
      if (name == null) {
        continue;
      }
      if (hasLineBreak(name)) {
        throw refuse(InvalidMessageException.HEADER_INJECTION, "a line break in the display name of " + where);
      }
      if (!validUtf16(name) || characters(name) > MAX_NAME_LENGTH || hasControl(name)) {
        throw refuse(
            InvalidMessageException.INVALID_NAME,
            "the display name of " + where + " is at most " + MAX_NAME_LENGTH + " characters of UTF-8 with no control character");
      }
    }
  }

  /**
   * The address rule of section 3: ASCII, at most 254 characters, one @, a local part of 1 to 64
   * characters, a domain with at least one dot and no empty label, no white space, no control
   * character, none of {@code <>()[],;:\"}.
   */
  private static void checkAddress(String field, String a) {
    if (hasLineBreak(a)) {
      throw refuse(InvalidMessageException.HEADER_INJECTION, "a line break in the address of " + field);
    }
    if (a.isEmpty()) {
      throw badAddress(field, "is empty");
    }
    if (a.getBytes(StandardCharsets.UTF_8).length > MAX_ADDRESS_LENGTH) {
      throw badAddress(field, "is longer than " + MAX_ADDRESS_LENGTH + " characters");
    }
    for (int i = 0; i < a.length(); i++) {
      char c = a.charAt(i);
      if (c >= 0x80) {
        throw badAddress(field, "is not ASCII");
      }
      if (c <= ' ' || c == 0x7f) {
        throw badAddress(field, "has white space or a control character");
      }
      if ("<>()[],;:\\\"".indexOf(c) >= 0) {
        throw badAddress(field, "has one of <>()[],;:\\\"");
      }
    }
    int at = a.indexOf('@');
    if (at < 0 || a.indexOf('@', at + 1) >= 0) {
      throw badAddress(field, "must have exactly one @");
    }
    String local = a.substring(0, at);
    String domain = a.substring(at + 1);
    if (local.isEmpty() || local.length() > MAX_LOCAL_PART) {
      throw badAddress(field, "must have a local part of 1 to " + MAX_LOCAL_PART + " characters");
    }
    if (domain.indexOf('.') < 0) {
      throw badAddress(field, "must have a domain with at least one dot");
    }
    for (String label : domain.split("\\.", -1)) {
      if (label.isEmpty()) {
        throw badAddress(field, "has an empty domain label");
      }
    }
  }

  private static InvalidMessageException badAddress(String field, String why) {
    return refuse(InvalidMessageException.INVALID_ADDRESS, "the address of " + field + " " + why);
  }

  private static boolean isSenderCode(String s) {
    if (s.isEmpty()) {
      return false;
    }
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      boolean ok = (c >= 'a' && c <= 'z') || (i > 0 && ((c >= '0' && c <= '9') || c == '-'));
      if (!ok) {
        return false;
      }
    }
    return true;
  }

  private static void checkSubject(@Nullable String s) {
    if (s != null && hasLineBreak(s)) {
      throw refuse(InvalidMessageException.HEADER_INJECTION, "a line break in the subject");
    }
    if (s == null || s.isEmpty() || !validUtf16(s) || characters(s) > MAX_SUBJECT_LENGTH || hasControl(s)) {
      throw refuse(
          InvalidMessageException.INVALID_SUBJECT,
          "the subject is 1 to " + MAX_SUBJECT_LENGTH + " characters of UTF-8 with no control character");
    }
  }

  private static void checkBodies(@Nullable String text, @Nullable String html) {
    String t = text == null ? "" : text;
    String h = html == null ? "" : html;
    if (t.isEmpty() && h.isEmpty()) {
      throw refuse(InvalidMessageException.NO_BODY, "a message needs a text or an HTML body");
    }
    if (!validUtf16(t) || !validUtf16(h)) {
      throw refuse(InvalidMessageException.INVALID_BODY, "a body is not valid UTF-8");
    }
    int bytes = t.getBytes(StandardCharsets.UTF_8).length + h.getBytes(StandardCharsets.UTF_8).length;
    if (bytes > MAX_BODY_BYTES) {
      throw refuse(InvalidMessageException.BODY_TOO_LARGE, "the bodies are " + bytes + " bytes, more than " + MAX_BODY_BYTES);
    }
    for (String body : List.of(t, h)) {
      String lower = body.toLowerCase(Locale.ROOT);
      for (String mark : PRESIGN_MARKS) {
        if (lower.contains(mark)) {
          throw refuse(
              InvalidMessageException.SIGNED_URL,
              "a body carries a presigned object-store URL: link to a route of the application that redirects to a fresh one");
        }
      }
    }
  }

  private static void checkReference(String s) {
    if (hasLineBreak(s)) {
      throw refuse(InvalidMessageException.HEADER_INJECTION, "a line break in the reference");
    }
    if (s.isEmpty() || !validUtf16(s) || characters(s) > MAX_REFERENCE_LENGTH) {
      throw refuse(InvalidMessageException.INVALID_REFERENCE, "the reference is 1 to " + MAX_REFERENCE_LENGTH + " characters of UTF-8");
    }
  }
}
