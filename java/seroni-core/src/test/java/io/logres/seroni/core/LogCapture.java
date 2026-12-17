package io.logres.seroni.core;

import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Captures what slf4j-simple writes (it writes to {@code System.err}, looked up per line) while
 * still passing it through. Tests in a module run one class at a time, so swapping the stream is
 * safe. Published in the test-jar for the modules that test what they log.
 */
public final class LogCapture implements AutoCloseable {

  private final PrintStream original;
  private final ByteArrayOutputStream captured = new ByteArrayOutputStream();

  private LogCapture() {
    this.original = System.err;
    OutputStream tee =
        new OutputStream() {
          @Override
          public void write(int b) {
            synchronized (captured) {
              captured.write(b);
            }
            original.write(b);
          }

          @Override
          public void write(byte[] b, int off, int len) {
            synchronized (captured) {
              captured.write(b, off, len);
            }
            original.write(b, off, len);
          }
        };
    System.setErr(new PrintStream(tee, true, StandardCharsets.UTF_8));
  }

  /**
   * Starts capturing.
   *
   * @return the capture; close it to stop
   */
  public static LogCapture start() {
    return new LogCapture();
  }

  /**
   * Everything logged so far.
   *
   * @return the text
   */
  public String text() {
    synchronized (captured) {
      return captured.toString(StandardCharsets.UTF_8);
    }
  }

  /**
   * The logged lines that contain every one of the given parts.
   *
   * @param parts what a line must contain
   * @return the lines, in order
   */
  public List<String> lines(String... parts) {
    List<String> out = new ArrayList<>();
    next:
    for (String line : text().split("\n", -1)) {
      for (String part : parts) {
        if (!line.contains(part)) {
          continue next;
        }
      }
      out.add(line);
    }
    return out;
  }

  @Override
  public void close() {
    System.setErr(original);
  }
}
