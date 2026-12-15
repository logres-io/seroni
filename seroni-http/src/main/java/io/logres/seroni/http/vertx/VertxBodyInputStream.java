package io.logres.seroni.http.vertx;

import io.vertx.core.Context;
import io.vertx.core.buffer.Buffer;
import io.vertx.core.http.HttpServerRequest;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.util.ArrayDeque;
import org.jspecify.annotations.Nullable;

/**
 * Back-pressured {@link InputStream} over a Vert.x {@link HttpServerRequest}, readable from the
 * request's virtual thread while every touch of the request itself stays on the event-loop
 * {@link Context}.
 *
 * <p>{@link #attach} installs handlers and pauses the request in the same event-loop tick so small
 * bodies arriving with the headers never race Vert.x's read state, while handlers that reject a
 * request before reading its body (for example a {@code Content-Length} 413 check) never drain the
 * socket.
 */
final class VertxBodyInputStream extends InputStream {

  private static final int HIGH_WATERMARK = 8;
  private static final int LOW_WATERMARK = 2;

  private final Context vertxContext;
  private final HttpServerRequest request;

  private final Object lock = new Object();
  private final ArrayDeque<Buffer> queue = new ArrayDeque<>();
  private boolean paused = true;
  private boolean eof;
  private boolean closed;
  private volatile boolean abandonedBeforeEof;
  private @Nullable Throwable failure;
  private @Nullable Buffer current;
  private int currentPos;

  private VertxBodyInputStream(Context vertxContext, HttpServerRequest request) {
    this.vertxContext = vertxContext;
    this.request = request;
  }

  /** Event-loop only: attaches handlers and pauses before handing off to a virtual thread. */
  static VertxBodyInputStream attach(Context vertxContext, HttpServerRequest request) {
    VertxBodyInputStream stream = new VertxBodyInputStream(vertxContext, request);
    request.handler(stream::onChunk);
    request.endHandler(v -> stream.onEnd());
    request.exceptionHandler(stream::onError);
    request.response().closeHandler(v -> stream.onConnectionClosed());
    request.pause();
    return stream;
  }

  private void ensureResumed() {
    synchronized (lock) {
      if (!paused) {
        return;
      }
      paused = false;
    }
    vertxContext.runOnContext(v -> request.resume());
  }

  private void onChunk(Buffer buf) {
    synchronized (lock) {
      if (closed) {
        return;
      }
      queue.addLast(buf);
      lock.notifyAll();
      if (!paused && queue.size() >= HIGH_WATERMARK) {
        paused = true;
        request.pause();
      }
    }
  }

  private void onEnd() {
    synchronized (lock) {
      eof = true;
      lock.notifyAll();
    }
  }

  private void onError(Throwable t) {
    synchronized (lock) {
      if (failure == null) {
        failure = t;
      }
      lock.notifyAll();
    }
  }

  private void onConnectionClosed() {
    synchronized (lock) {
      if (!eof && failure == null) {
        failure = new IOException("connection closed before request body completed");
      }
      lock.notifyAll();
    }
  }

  @Override
  public int read() throws IOException {
    byte[] one = new byte[1];
    int n = read(one, 0, 1);
    return n == -1 ? -1 : one[0] & 0xFF;
  }

  @Override
  public int read(byte[] b, int off, int len) throws IOException {
    if (len == 0) {
      return 0;
    }
    ensureResumed();
    synchronized (lock) {
      while (true) {
        Buffer cur = current;
        if (cur != null && currentPos < cur.length()) {
          int n = Math.min(len, cur.length() - currentPos);
          cur.getBytes(currentPos, currentPos + n, b, off);
          currentPos += n;
          return n;
        }
        Buffer next = queue.pollFirst();
        if (next != null) {
          current = next;
          currentPos = 0;
          if (paused && queue.size() <= LOW_WATERMARK) {
            paused = false;
            vertxContext.runOnContext(v -> request.resume());
          }
          continue;
        }
        Throwable err = failure;
        if (err != null) {
          throw new IOException("reading the request body", err);
        }
        if (eof) {
          return -1;
        }
        try {
          lock.wait();
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new InterruptedIOException("interrupted while reading the request body");
        }
      }
    }
  }

  /**
   * Abandons unread body bytes without touching the connection itself, so any response already
   * queued can flush cleanly before the caller decides whether to close the connection.
   */
  @Override
  public void close() {
    boolean reachedEof;
    synchronized (lock) {
      reachedEof = eof;
      closed = true;
      queue.clear();
    }
    if (reachedEof) {
      return;
    }
    abandonedBeforeEof = true;
    vertxContext.runOnContext(v -> request.resume());
  }

  boolean abandonedBeforeEof() {
    return abandonedBeforeEof;
  }
}
