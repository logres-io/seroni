package io.flowcatalyst.framework.mail;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/**
 * Pure-JDK SMTP transport for {@link Mails.Driver#SMTP} ({@code docs/contracts/standalone.md}
 * section 4). Zero external dependencies; enforces TLS policy and rejects CR/LF header injection.
 */
final class SmtpDelivery {

  private static final Logger LOG = LoggerFactory.getLogger(SmtpDelivery.class);
  private static final JsonMapper JSON = JsonMapper.builder().build();
  private static final int CONNECT_TIMEOUT_MS = 15_000;
  private static final int READ_TIMEOUT_MS = 30_000;

  record Config(
      String host,
      int port,
      String from,
      @Nullable String username,
      @Nullable String password,
      Mails.SmtpTlsMode tlsMode) {}

  private SmtpDelivery() {}

  static boolean hasCrlf(String s) {
    return s.indexOf('\r') >= 0 || s.indexOf('\n') >= 0;
  }

  static String extractEnvelopeAddress(String raw) {
    String trimmed = raw.trim();
    int lt = trimmed.indexOf('<');
    int gt = trimmed.indexOf('>');
    String addr = (lt >= 0 && gt > lt) ? trimmed.substring(lt + 1, gt).trim() : trimmed;
    int at = addr.indexOf('@');
    if (at <= 0 || at == addr.length() - 1 || addr.indexOf(' ') >= 0 || hasCrlf(addr)) {
      throw new IllegalArgumentException("invalid email address");
    }
    return addr;
  }

  static void deliverOutboxItem(Config cfg, String rawJson) throws IOException {
    JsonNode root = JSON.readTree(rawJson);
    String mailId = root.path("id").asString("");
    String mailType = root.path("type").asString("");
    String subject = root.path("subject").asString("");
    String replyTo = root.path("replyTo").asString("");
    String text = root.path("text").asString("");
    String html = root.path("html").asString("");

    if (hasCrlf(subject) || hasCrlf(replyTo)) {
      throw new IllegalArgumentException("mail header contains CR or LF");
    }

    List<String> envelopeRecipients = new ArrayList<>();
    List<String> toHeaders = readAddresses(root.get("to"), envelopeRecipients);
    List<String> ccHeaders = readAddresses(root.get("cc"), envelopeRecipients);
    readAddresses(root.get("bcc"), envelopeRecipients);
    if (toHeaders.isEmpty()) {
      throw new IllegalArgumentException("MAIL outbox payload has no recipients");
    }

    String envelopeFrom = extractEnvelopeAddress(cfg.from());
    String mimeBody = buildMime(cfg.from(), toHeaders, ccHeaders, replyTo, subject, text, html);
    send(cfg, envelopeFrom, envelopeRecipients, mimeBody);

    LOG.atInfo()
        .addKeyValue("mail_id", mailId)
        .addKeyValue("mail_type", mailType)
        .addKeyValue("recipients", envelopeRecipients.size())
        .log("mail delivered via smtp");
  }

  private static List<String> readAddresses(@Nullable JsonNode arr, List<String> envelope) {
    List<String> headers = new ArrayList<>();
    if (arr == null || !arr.isArray()) {
      return headers;
    }
    for (JsonNode entry : arr) {
      String addr = entry.path("address").asString("");
      String name = entry.path("name").asString("");
      if (hasCrlf(addr) || hasCrlf(name)) {
        throw new IllegalArgumentException("recipient contains CR or LF");
      }
      String clean = extractEnvelopeAddress(addr);
      envelope.add(clean);
      if (name.isBlank()) {
        headers.add(clean);
      } else {
        headers.add(encodeWord(name) + " <" + clean + ">");
      }
    }
    return headers;
  }

  private static String encodeWord(String value) {
    boolean ascii = true;
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      if (c < 0x20 || c > 0x7e) {
        ascii = false;
        break;
      }
    }
    if (ascii && value.indexOf('"') < 0 && value.indexOf('\\') < 0) {
      return value;
    }
    return "=?UTF-8?B?" + Base64.getEncoder().encodeToString(value.getBytes(StandardCharsets.UTF_8)) + "?=";
  }

  private static String buildMime(
      String fromHeader,
      List<String> toHeaders,
      List<String> ccHeaders,
      String replyTo,
      String subject,
      String text,
      String html) {
    StringBuilder sb = new StringBuilder();
    sb.append("From: ").append(fromHeader).append("\r\n");
    sb.append("To: ").append(String.join(", ", toHeaders)).append("\r\n");
    if (!ccHeaders.isEmpty()) {
      sb.append("Cc: ").append(String.join(", ", ccHeaders)).append("\r\n");
    }
    if (!replyTo.isEmpty()) {
      sb.append("Reply-To: ").append(replyTo).append("\r\n");
    }
    sb.append("Subject: ").append(encodeWord(subject)).append("\r\n");
    sb.append("MIME-Version: 1.0\r\n");

    if (!text.isEmpty() && !html.isEmpty()) {
      String boundary = "fw-" + UUID.randomUUID().toString().replace("-", "");
      sb.append("Content-Type: multipart/alternative; boundary=\"").append(boundary).append("\"\r\n\r\n");
      appendBase64Part(sb, boundary, "text/plain; charset=UTF-8", text);
      appendBase64Part(sb, boundary, "text/html; charset=UTF-8", html);
      sb.append("--").append(boundary).append("--\r\n");
    } else if (!html.isEmpty()) {
      sb.append("Content-Type: text/html; charset=UTF-8\r\n");
      sb.append("Content-Transfer-Encoding: base64\r\n\r\n");
      sb.append(Base64.getMimeEncoder(76, new byte[] {'\r', '\n'}).encodeToString(html.getBytes(StandardCharsets.UTF_8)));
      sb.append("\r\n");
    } else {
      sb.append("Content-Type: text/plain; charset=UTF-8\r\n");
      sb.append("Content-Transfer-Encoding: base64\r\n\r\n");
      sb.append(Base64.getMimeEncoder(76, new byte[] {'\r', '\n'}).encodeToString(text.getBytes(StandardCharsets.UTF_8)));
      sb.append("\r\n");
    }
    return sb.toString();
  }

  private static void appendBase64Part(StringBuilder sb, String boundary, String contentType, String body) {
    sb.append("--").append(boundary).append("\r\n");
    sb.append("Content-Type: ").append(contentType).append("\r\n");
    sb.append("Content-Transfer-Encoding: base64\r\n\r\n");
    sb.append(Base64.getMimeEncoder(76, new byte[] {'\r', '\n'}).encodeToString(body.getBytes(StandardCharsets.UTF_8)));
    sb.append("\r\n");
  }

  private static void send(Config cfg, String from, List<String> recipients, String message) throws IOException {
    Socket raw = new Socket();
    raw.connect(new InetSocketAddress(cfg.host(), cfg.port()), CONNECT_TIMEOUT_MS);
    raw.setSoTimeout(READ_TIMEOUT_MS);
    Socket socket = raw;
    try {
      if (cfg.tlsMode() == Mails.SmtpTlsMode.TLS) {
        socket = upgradeTls(raw, cfg.host(), cfg.port());
      }
      BufferedReader in = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
      BufferedWriter out = new BufferedWriter(new OutputStreamWriter(socket.getOutputStream(), StandardCharsets.UTF_8));

      expectCode(in, 220);
      List<String> ehlo = command(in, out, "EHLO localhost", 250);

      if (cfg.tlsMode() == Mails.SmtpTlsMode.STARTTLS) {
        boolean supportsStartTls = ehlo.stream().anyMatch(line -> line.toUpperCase(java.util.Locale.ROOT).contains("STARTTLS"));
        if (!supportsStartTls) {
          throw new IOException("SMTP server does not advertise STARTTLS");
        }
        command(in, out, "STARTTLS", 220);
        socket = upgradeTls(socket, cfg.host(), cfg.port());
        in = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
        out = new BufferedWriter(new OutputStreamWriter(socket.getOutputStream(), StandardCharsets.UTF_8));
        command(in, out, "EHLO localhost", 250);
      }

      if (cfg.username() != null && !cfg.username().isEmpty()) {
        String pwd = cfg.password() == null ? "" : cfg.password();
        String token =
            Base64.getEncoder()
                .encodeToString(("\0" + cfg.username() + "\0" + pwd).getBytes(StandardCharsets.UTF_8));
        command(in, out, "AUTH PLAIN " + token, 235);
      }

      command(in, out, "MAIL FROM:<" + from + ">", 250);
      for (String rcpt : recipients) {
        command(in, out, "RCPT TO:<" + rcpt + ">", 250, 251);
      }
      command(in, out, "DATA", 354);
      // Dot-stuff lines beginning with '.' per RFC 5321 section 4.5.2.
      String[] lines = message.split("\r\n", -1);
      for (String line : lines) {
        if (line.startsWith(".")) {
          out.write('.');
        }
        out.write(line);
        out.write("\r\n");
      }
      out.write(".\r\n");
      out.flush();
      expectCode(in, 250);
      command(in, out, "QUIT", 221);
    } finally {
      socket.close();
    }
  }

  private static SSLSocket upgradeTls(Socket underlying, String host, int port) throws IOException {
    SSLSocketFactory factory = (SSLSocketFactory) SSLSocketFactory.getDefault();
    SSLSocket tls = (SSLSocket) factory.createSocket(underlying, host, port, true);
    SSLParameters params = tls.getSSLParameters();
    params.setEndpointIdentificationAlgorithm("HTTPS");
    tls.setSSLParameters(params);
    tls.startHandshake();
    return tls;
  }

  private static List<String> command(BufferedReader in, BufferedWriter out, String cmd, int... expected)
      throws IOException {
    out.write(cmd);
    out.write("\r\n");
    out.flush();
    return expectCode(in, expected);
  }

  private static List<String> expectCode(BufferedReader in, int... expected) throws IOException {
    List<String> lines = new ArrayList<>();
    int code = -1;
    while (true) {
      String line = in.readLine();
      if (line == null) {
        throw new IOException("SMTP connection closed unexpectedly");
      }
      lines.add(line);
      if (line.length() < 3) {
        throw new IOException("malformed SMTP response: " + line);
      }
      code = Integer.parseInt(line.substring(0, 3));
      if (line.length() == 3 || line.charAt(3) == ' ') {
        break;
      }
    }
    for (int ok : expected) {
      if (code == ok) {
        return lines;
      }
    }
    throw new IOException("unexpected SMTP response code " + code);
  }
}
