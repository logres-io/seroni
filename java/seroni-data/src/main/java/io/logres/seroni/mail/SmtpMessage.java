package io.logres.seroni.mail;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.JsonNode;

/**
 * The text of the message {@code mail.driver=smtp} sends, byte for byte what {@code
 * conformance/mail/smtp.json} fixes: quoted-printable bodies, RFC 2047 words of at most 75
 * characters, CRLF line ends. The quoted-printable and word rules are the ones Go's {@code mime}
 * packages apply.
 */
final class SmtpMessage {

  private SmtpMessage() {}

  private static final char[] UPPER_HEX = "0123456789ABCDEF".toCharArray();
  private static final int LINE_MAX = 76;
  private static final int WORD_CONTENT_MAX = 75 - "=?utf-8?q?".length() - "?=".length();
  private static final int WORD_BASE64_MAX = WORD_CONTENT_MAX / 4 * 3;

  private static final Pattern ATOM =
      Pattern.compile("[A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~]+(\\.[A-Za-z0-9!#$%&'*+\\-/=?^_`{|}~]+)*");
  private static final Pattern NAME_SPECIALS = Pattern.compile("[\"#$%&'(),.:;<>@\\[\\]^`{|}~]");
  private static final Pattern ENVELOPE =
      Pattern.compile("^(?:(?:\"(?:[^\"\\\\]|\\\\.)*\"|[^\"<>@,;:]*)\\s*<([^<>\\s]+)>|([^<>\\s]+))$");
  private static final Pattern ADDRESS_FORBIDDEN = Pattern.compile("[(),:;<>\\[\\]\\\\\"]");

  /**
   * The bare address of an address field, which may carry a display name.
   *
   * @param raw the field, such as {@code Orders <noreply@orders.example>}
   * @return the address, or empty when the field is not exactly one address
   */
  static Optional<String> envelopeAddress(String raw) {
    Matcher m = ENVELOPE.matcher(raw.strip());
    if (!m.matches()) {
      return Optional.empty();
    }
    String address = m.group(1) != null ? m.group(1) : m.group(2);
    int at = address.lastIndexOf('@');
    if (at < 1
        || at == address.length() - 1
        || at != address.indexOf('@')
        || ADDRESS_FORBIDDEN.matcher(address).find()) {
      return Optional.empty();
    }
    return Optional.of(address);
  }

  /** One recipient: the bare address and the optional display name. */
  record Recipient(String address, String name) {}

  /**
   * Builds the DATA text of one mail.
   *
   * @param from the value of {@code mail.smtp.from}, written as the From header
   * @param item the mail item (section 5 of the mail contract)
   * @param boundary the multipart boundary, used only when the mail has both bodies
   * @return the message, before dot-stuffing
   */
  static String build(String from, JsonNode item, String boundary) {
    String subject = item.path("subject").asString("");
    String replyTo = item.path("replyTo").asString("");
    String text = item.path("text").asString("");
    String html = item.path("html").asString("");
    StringBuilder sb = new StringBuilder();
    sb.append("From: ").append(from).append("\r\n");
    sb.append("To: ").append(headerList(recipients(item.get("to")))).append("\r\n");
    List<Recipient> cc = recipients(item.get("cc"));
    if (!cc.isEmpty()) {
      sb.append("Cc: ").append(headerList(cc)).append("\r\n");
    }
    if (!replyTo.isEmpty()) {
      sb.append("Reply-To: ").append(replyTo).append("\r\n");
    }
    sb.append("Subject: ").append(qWord(subject)).append("\r\n");
    sb.append("MIME-Version: 1.0\r\n");
    if (!text.isEmpty() && !html.isEmpty()) {
      sb.append("Content-Type: multipart/alternative; boundary=\"").append(boundary).append("\"\r\n\r\n");
      part(sb, boundary, "text/plain; charset=utf-8", text);
      part(sb, boundary, "text/html; charset=utf-8", html);
      sb.append("--").append(boundary).append("--\r\n");
    } else {
      sb.append("Content-Type: ").append(html.isEmpty() ? "text/plain" : "text/html").append("; charset=utf-8\r\n");
      sb.append("Content-Transfer-Encoding: quoted-printable\r\n\r\n");
      sb.append(quotedPrintable(html.isEmpty() ? text : html));
    }
    return sb.toString();
  }

  private static void part(StringBuilder sb, String boundary, String contentType, String body) {
    sb.append("--").append(boundary).append("\r\n");
    sb.append("Content-Transfer-Encoding: quoted-printable\r\n");
    sb.append("Content-Type: ").append(contentType).append("\r\n\r\n");
    sb.append(quotedPrintable(body)).append("\r\n");
  }

  /** The recipients of a {@code to}, {@code cc} or {@code bcc} member; an absent member is empty. */
  static List<Recipient> recipients(@Nullable JsonNode list) {
    List<Recipient> out = new ArrayList<>();
    if (list == null || !list.isArray()) {
      return out;
    }
    for (JsonNode entry : list) {
      String address = entry.path("address").asString("");
      String name = entry.path("name").asString("");
      if (SmtpDelivery.hasCrlf(address) || SmtpDelivery.hasCrlf(name)) {
        throw new IllegalArgumentException("recipient contains CR or LF");
      }
      String bare = envelopeAddress(address).orElseThrow(() -> new IllegalArgumentException("invalid email address"));
      out.add(new Recipient(bare, name));
    }
    return out;
  }

  private static String headerList(List<Recipient> list) {
    return String.join(", ", list.stream().map(SmtpMessage::formatAddress).toList());
  }

  private static String formatAddress(Recipient r) {
    int at = r.address().lastIndexOf('@');
    String local = r.address().substring(0, at);
    String angle =
        "<" + (ATOM.matcher(local).matches() ? local : quoted(local)) + "@" + r.address().substring(at + 1) + ">";
    String name = r.name();
    if (name.isEmpty()) {
      return angle;
    }
    if (!needsWord(name)) {
      return quoted(name) + " " + angle;
    }
    return (NAME_SPECIALS.matcher(name).find() ? bWord(name) : qWord(name)) + " " + angle;
  }

  private static String quoted(String s) {
    return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
  }

  private static boolean needsWord(String s) {
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if ((c < 0x20 && c != '\t') || c > 0x7e) {
        return true;
      }
    }
    return false;
  }

  /** The Q word of a value, split into words of at most 75 characters; the value itself when ASCII. */
  static String qWord(String s) {
    if (!needsWord(s)) {
      return s;
    }
    StringBuilder out = new StringBuilder("=?utf-8?q?");
    int length = 0;
    for (int i = 0; i < s.length(); ) {
      int cp = s.codePointAt(i);
      i += Character.charCount(cp);
      String encoded;
      if (cp == ' ') {
        encoded = "_";
      } else if (cp > 0x20 && cp <= 0x7e && cp != '=' && cp != '?' && cp != '_') {
        encoded = Character.toString(cp);
      } else {
        StringBuilder hex = new StringBuilder();
        for (byte b : new String(Character.toChars(cp)).getBytes(StandardCharsets.UTF_8)) {
          hex.append('=').append(UPPER_HEX[(b & 0xff) >> 4]).append(UPPER_HEX[b & 0x0f]);
        }
        encoded = hex.toString();
      }
      if (length + encoded.length() > WORD_CONTENT_MAX) {
        out.append("?= =?utf-8?q?");
        length = 0;
      }
      out.append(encoded);
      length += encoded.length();
    }
    return out.append("?=").toString();
  }

  private static String bWord(String s) {
    List<String> words = new ArrayList<>();
    StringBuilder part = new StringBuilder();
    int bytes = 0;
    for (int i = 0; i < s.length(); ) {
      int cp = s.codePointAt(i);
      i += Character.charCount(cp);
      String ch = Character.toString(cp);
      int size = ch.getBytes(StandardCharsets.UTF_8).length;
      if (bytes + size > WORD_BASE64_MAX) {
        words.add(base64Word(part));
        part.setLength(0);
        bytes = 0;
      }
      part.append(ch);
      bytes += size;
    }
    words.add(base64Word(part));
    return String.join(" ", words);
  }

  private static String base64Word(CharSequence part) {
    return "=?utf-8?b?"
        + Base64.getEncoder().encodeToString(part.toString().getBytes(StandardCharsets.UTF_8))
        + "?=";
  }

  /**
   * Quoted-printable text (RFC 2045 section 6.7): lines of at most 76 characters with soft breaks,
   * every line break (CRLF, LF or a bare CR) written as CRLF, a blank or tab before a line end
   * encoded, and no line end after the last line.
   */
  static String quotedPrintable(String text) {
    StringBuilder out = new StringBuilder();
    StringBuilder line = new StringBuilder();
    boolean afterCr = false;
    for (byte raw : text.getBytes(StandardCharsets.UTF_8)) {
      int b = raw & 0xff;
      if (b == '\n' || b == '\r') {
        if (afterCr && b == '\n') {
          afterCr = false;
          continue;
        }
        if (b == '\r') {
          afterCr = true;
        }
        encodeTrailingBlank(out, line);
        out.append(line).append("\r\n");
        line.setLength(0);
      } else if ((b >= 0x21 && b <= 0x7e && b != '=') || b == ' ' || b == '\t') {
        if (line.length() == LINE_MAX - 1) {
          out.append(line).append("=\r\n");
          line.setLength(0);
        }
        line.append((char) b);
        afterCr = false;
      } else {
        encodeByte(out, line, b);
      }
    }
    encodeTrailingBlank(out, line);
    return out.append(line).toString();
  }

  private static void encodeByte(StringBuilder out, StringBuilder line, int b) {
    if (LINE_MAX - 1 - line.length() < 3) {
      out.append(line).append("=\r\n");
      line.setLength(0);
    }
    line.append('=').append(UPPER_HEX[b >> 4]).append(UPPER_HEX[b & 0x0f]);
  }

  private static void encodeTrailingBlank(StringBuilder out, StringBuilder line) {
    if (line.isEmpty()) {
      return;
    }
    char last = line.charAt(line.length() - 1);
    if (last == ' ' || last == '\t') {
      line.setLength(line.length() - 1);
      encodeByte(out, line, last);
    }
  }
}
