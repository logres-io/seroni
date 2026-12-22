package io.logres.seroni.http.vertx;

import io.vertx.core.Context;
import io.vertx.core.buffer.Buffer;
import io.vertx.core.http.HttpServerResponse;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * {@link OutputStream} bridging a streamed {@link io.logres.seroni.http.Response} from
 * the request's virtual thread onto Vert.x's event loop via {@link Context#runOnContext}.
 *
 * <p>Each {@link #flush} (and every buffer fill) writes a chunk on the loop and waits for Vert.x's
 * write future, providing backpressure and surfacing client disconnects as {@link IOException}.
 *
 * <p>The body's writer may close it, which only sends what is buffered: a writer that is failing
 * closes its stream too, on the way out. The response is ended by {@link #finish}, which the server
 * calls once the writer has returned.
 */
final class VertxResponseOutputStream extends OutputStream {

  private static final int BUFFER_LIMIT = 16 * 1024;

  private final Context requestContext;
  private final HttpServerResponse response;
  private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();
  private final AtomicBoolean disconnected = new AtomicBoolean();
  private boolean closed;

  VertxResponseOutputStream(Context requestContext, HttpServerResponse response) {
    this.requestContext = requestContext;
    this.response = response;
    requestContext.runOnContext(
        v -> {
          response.closeHandler(ignored -> disconnected.set(true));
          response.exceptionHandler(t -> disconnected.set(true));
        });
  }

  @Override
  public void write(int b) throws IOException {
    ensureOpen();
    buffer.write(b);
    if (buffer.size() >= BUFFER_LIMIT) {
      flush();
    }
  }

  @Override
  public void write(byte[] b, int off, int len) throws IOException {
    ensureOpen();
    if (len == 0) {
      return;
    }
    buffer.write(b, off, len);
    if (buffer.size() >= BUFFER_LIMIT) {
      flush();
    }
  }

  @Override
  public void flush() throws IOException {
    ensureOpen();
    if (buffer.size() == 0) {
      return;
    }
    byte[] bytes = buffer.toByteArray();
    buffer.reset();
    writeChunk(Buffer.buffer(bytes));
  }

  @Override
  public void close() throws IOException {
    if (closed) {
      return;
    }
    if (!disconnected.get()) {
      flush();
    }
    closed = true;
  }

  /** Sends what is buffered and ends the response: the body is complete. */
  void finish() throws IOException {
    close();
    if (!disconnected.get()) {
      endResponse();
    }
  }

  /** Whether the client has gone, so that a write that failed says nothing about the body. */
  boolean disconnected() {
    return disconnected.get();
  }

  private void ensureOpen() throws IOException {
    if (closed) {
      throw new IOException("stream closed");
    }
    if (disconnected.get()) {
      throw new IOException("client disconnected");
    }
  }

  private void writeChunk(Buffer chunk) throws IOException {
    CompletableFuture<Void> done = new CompletableFuture<>();
    requestContext.runOnContext(
        v -> {
          if (response.closed() || response.ended()) {
            disconnected.set(true);
            done.completeExceptionally(new IOException("client disconnected"));
            return;
          }
          response
              .write(chunk)
              .onComplete(
                  ar -> {
                    if (ar.succeeded()) {
                      done.complete(null);
                    } else {
                      disconnected.set(true);
                      done.completeExceptionally(ar.cause());
                    }
                  });
        });
    await(done);
  }

  private void endResponse() throws IOException {
    CompletableFuture<Void> done = new CompletableFuture<>();
    requestContext.runOnContext(
        v -> {
          if (response.closed() || response.ended()) {
            done.complete(null);
            return;
          }
          response
              .end()
              .onComplete(
                  ar -> {
                    if (ar.succeeded()) {
                      done.complete(null);
                    } else {
                      disconnected.set(true);
                      done.completeExceptionally(ar.cause());
                    }
                  });
        });
    await(done);
  }

  private static void await(CompletableFuture<Void> done) throws IOException {
    try {
      done.get();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new InterruptedIOException("interrupted while writing the response");
    } catch (ExecutionException e) {
      Throwable cause = e.getCause();
      if (cause instanceof IOException io) {
        throw io;
      }
      throw new IOException("writing the response failed", cause);
    }
  }
}
