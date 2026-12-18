package io.logres.seroni.mail;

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
import tools.jackson.databind.JsonNode;

/**
 * The built-in {@link MailSender}, for {@link Mails.Driver#SMTP} ({@code docs/contracts/standalone.md}
 * section 4). Pure JDK, no external dependencies; enforces the TLS policy, rejects CR/LF header
 * injection, and never logs or traces a recipient or the password.
 */
final class SmtpDelivery implements MailSender {

  private final Config config;

  SmtpDelivery(Config config) {
    this.config = config;
  }

  @Override
  public void send(JsonNode item) throws IOException {
    deliver(config, item);
  }

  private static final int CONNECT_TIMEOUT_MS = 15_000;
  private static final int READ_TIMEOUT_MS = 30_000;

  record Config(
      String host,
      int port,
      String from,
      @Nullable String username,
      @Nullable String password,
      Mails.SmtpTlsMode tlsMode) {}

  static boolean hasCrlf(String s) {
    return s.indexOf('\r') >= 0 || s.indexOf('\n') >= 0;
  }

  /**
   * The bare address of {@code mail.smtp.from}.
   *
   * @param raw the setting
   * @return the address
   * @throws IllegalArgumentException when the value is not exactly one address
   */
  static String extractEnvelopeAddress(String raw) {
    if (hasCrlf(raw)) {
      throw new IllegalArgumentException("invalid email address");
    }
    return SmtpMessage.envelopeAddress(raw).orElseThrow(() -> new IllegalArgumentException("invalid email address"));
  }

  private static void deliver(Config cfg, JsonNode root) throws IOException {
    String subject = root.path("subject").asString("");
    String replyTo = root.path("replyTo").asString("");
    if (hasCrlf(subject) || hasCrlf(replyTo)) {
      throw new IllegalArgumentException("mail header contains CR or LF");
    }

    List<SmtpMessage.Recipient> to = SmtpMessage.recipients(root.get("to"));
    if (to.isEmpty()) {
      throw new IllegalArgumentException("the mail has no recipients");
    }
    List<String> envelopeRecipients = new ArrayList<>();
    for (List<SmtpMessage.Recipient> group :
        List.of(to, SmtpMessage.recipients(root.get("cc")), SmtpMessage.recipients(root.get("bcc")))) {
      group.forEach(r -> envelopeRecipients.add(r.address()));
    }

    String envelopeFrom = extractEnvelopeAddress(cfg.from());
    String boundary = "fw-" + UUID.randomUUID().toString().replace("-", "");
    transmit(cfg, envelopeFrom, envelopeRecipients, SmtpMessage.build(cfg.from(), root, boundary));
  }

  private static void transmit(Config cfg, String from, List<String> recipients, String message) throws IOException {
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
      int count = lines.length;
      if (lines[count - 1].isEmpty()) {
        count--; // the message already ends with a line end
      }
      for (int i = 0; i < count; i++) {
        if (lines[i].startsWith(".")) {
          out.write('.');
        }
        out.write(lines[i]);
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
