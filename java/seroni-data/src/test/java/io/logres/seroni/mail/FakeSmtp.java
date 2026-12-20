package io.logres.seroni.mail;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/** A fake SMTP server on a loopback port: records what one or more mails send. */
final class FakeSmtp implements AutoCloseable {
  final ServerSocket server;
  final Thread loop;
  final AtomicReference<String> from = new AtomicReference<>("");
  final List<String> rcpts = new ArrayList<>();
  final AtomicReference<String> data = new AtomicReference<>("");
  final AtomicInteger delivered = new AtomicInteger();

  FakeSmtp() throws IOException {
    this.server = new ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
    this.loop = Thread.ofVirtual().start(this::acceptLoop);
  }

  int port() {
    return server.getLocalPort();
  }

  private void acceptLoop() {
    while (!server.isClosed()) {
      try {
        Socket s = server.accept();
        Thread.ofVirtual().start(() -> handle(s));
      } catch (IOException ignored) {
        return;
      }
    }
  }

  private void handle(Socket s) {
    try (s;
        BufferedReader in =
            new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
        BufferedWriter out =
            new BufferedWriter(new OutputStreamWriter(s.getOutputStream(), StandardCharsets.UTF_8))) {
      writeLine(out, "220 fake.local ESMTP");
      String line;
      while ((line = in.readLine()) != null) {
        String upper = line.toUpperCase(java.util.Locale.ROOT);
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          writeLine(out, "250 fake.local");
        } else if (upper.startsWith("MAIL FROM:")) {
          from.set(line.substring("MAIL FROM:".length()).trim());
          writeLine(out, "250 OK");
        } else if (upper.startsWith("RCPT TO:")) {
          synchronized (rcpts) {
            rcpts.add(line.substring("RCPT TO:".length()).trim());
          }
          writeLine(out, "250 OK");
        } else if (upper.equals("DATA")) {
          writeLine(out, "354 Go ahead");
          StringBuilder sb = new StringBuilder();
          String dl;
          while ((dl = in.readLine()) != null && !dl.equals(".")) {
            sb.append(dl).append("\r\n");
          }
          data.set(sb.toString());
          delivered.incrementAndGet();
          writeLine(out, "250 OK");
        } else if (upper.equals("QUIT")) {
          writeLine(out, "221 Bye");
          return;
        } else {
          writeLine(out, "250 OK");
        }
      }
    } catch (IOException ignored) {
      // closed
    }
  }

  private static void writeLine(BufferedWriter out, String s) throws IOException {
    out.write(s);
    out.write("\r\n");
    out.flush();
  }

  @Override
  public void close() throws IOException {
    server.close();
  }
}
