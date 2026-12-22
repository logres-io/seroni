package io.logres.seroni.http.vertx;

import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.http.Dispatcher;
import io.logres.seroni.http.HttpErrors;
import io.logres.seroni.http.Method;
import io.logres.seroni.http.RawRequest;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.Response;
import io.netty.buffer.Unpooled;
import io.vertx.core.Context;
import io.vertx.core.Future;
import io.vertx.core.Vertx;
import io.vertx.core.VertxOptions;
import io.vertx.core.buffer.Buffer;
import io.vertx.core.file.FileSystemOptions;
import io.vertx.core.http.HttpServerOptions;
import io.vertx.core.http.HttpServerRequest;
import io.vertx.core.http.HttpServerResponse;
import io.vertx.core.http.HttpVersion;
import io.vertx.core.internal.VertxInternal;
import io.vertx.core.internal.buffer.BufferInternal;
import io.vertx.core.net.SocketAddress;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.LockSupport;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The running Vert.x 5 server. Built by {@link io.logres.seroni.http.Http}; started on
 * serve and stopped on stopServing.
 *
 * <p>Uses one Netty/Vert.x event loop solely for socket I/O, HTTP framing and response writes,
 * dispatching every request onto its own virtual thread and marshalling response writes back via
 * {@link Context#runOnContext}.
 */
public final class HttpServer implements io.logres.seroni.http.HttpServer {

  private static final Logger LOG = LoggerFactory.getLogger(HttpServer.class);

  private static final byte[] DRAINING_BODY =
      "{\"error\":\"UNAVAILABLE\",\"message\":\"the server is shutting down\"}"
          .getBytes(StandardCharsets.UTF_8);

  /**
   * The request line and headers together (HTTP contract section 14). Vert.x's default of 8 KiB is
   * too small for a bearer token signed with ML-DSA-65: the signature alone is 4.4 KiB, and the
   * token grows with the caller's roles.
   */
  static final int MAX_REQUEST_HEADER_BYTES = 32 * 1024;

  private final String host;
  private final int requestedPort;
  private final long maxBodyBytes;
  private final int maxConnections;
  private final Duration requestTimeout;
  private final @Nullable Duration configuredGrace;
  private Duration shutdownGrace = Duration.ZERO;
  private final MonotonicClock clock;
  private final int configuredEventLoops;
  private final String ioTransport;

  private final AtomicBoolean draining = new AtomicBoolean();
  private final AtomicInteger activeConnections = new AtomicInteger();
  private final Set<Thread> inFlight = ConcurrentHashMap.newKeySet();
  private final List<Runnable> beforeDrain = new CopyOnWriteArrayList<>();

  private volatile @Nullable Vertx vertx;
  private volatile io.vertx.core.http.@Nullable HttpServer server;
  private final List<io.vertx.core.http.HttpServer> extraServers = new ArrayList<>();
  private volatile @Nullable ExecutorService executor;
  private volatile int boundPort = -1;

  HttpServer(
      String host,
      int port,
      long maxBodyBytes,
      Duration requestTimeout,
      @Nullable Duration shutdownGrace,
      MonotonicClock clock) {
    this(host, port, maxBodyBytes, 0, requestTimeout, shutdownGrace, clock, 0, "nio");
  }

  public HttpServer(
      String host,
      int port,
      long maxBodyBytes,
      int maxConnections,
      Duration requestTimeout,
      @Nullable Duration shutdownGrace,
      MonotonicClock clock) {
    this(host, port, maxBodyBytes, maxConnections, requestTimeout, shutdownGrace, clock, 0, "nio");
  }

  public HttpServer(
      String host,
      int port,
      long maxBodyBytes,
      int maxConnections,
      Duration requestTimeout,
      @Nullable Duration shutdownGrace,
      MonotonicClock clock,
      int eventLoops,
      String ioTransport) {
    this.host = host;
    this.requestedPort = port;
    this.maxBodyBytes = maxBodyBytes;
    this.maxConnections = maxConnections;
    this.requestTimeout = requestTimeout;
    this.configuredGrace = shutdownGrace;
    this.clock = clock;
    this.configuredEventLoops = eventLoops;
    this.ioTransport = ioTransport;
  }

  /**
   * The port the server is bound to; useful when {@code http.port} is {@code 0}.
   *
   * @return the bound port
   * @throws IllegalStateException when the server is not running
   */
  @Override
  public int port() {
    int p = boundPort;
    if (server == null || p <= 0) {
      throw new IllegalStateException("the HTTP server is not listening");
    }
    return p;
  }

  /**
   * Whether shutdown has begun. New requests get 503 and {@code /health/ready} reports down.
   *
   * @return true once shutdown has started
   */
  @Override
  public boolean isDraining() {
    return draining.get();
  }

  /**
   * Adds an action that runs when shutdown begins, <em>before</em> the drain: after new requests
   * start getting {@code 503} and readiness reports down, and before the server waits for the
   * requests in flight. Use it to end long-lived responses (a server-sent event stream) so they do
   * not hold the drain until {@code http.shutdown-grace} runs out; {@code EventStreams} registers
   * itself here.
   *
   * <p>Actions run once, in the order they were added, on the thread that stops the server. One
   * that throws is logged at WARN and the rest still run. Keep them short: they delay the drain.
   *
   * @param action what to run
   */
  @Override
  public void beforeDrain(Runnable action) {
    beforeDrain.add(action);
  }

  /**
   * Starts listening.
   *
   * @param dispatcher what handles requests
   * @param defaultGrace the shutdown grace when {@code http.shutdown-grace} is not set
   * @throws IllegalStateException when the address cannot be bound
   */
  public void start(Dispatcher dispatcher, Duration defaultGrace) {
    Duration configured = configuredGrace;
    this.shutdownGrace = configured != null ? configured : defaultGrace;
    int loops =
        requestedPort == 0
            ? 1
            : (configuredEventLoops > 0
                ? configuredEventLoops
                : Math.min(Math.max(1, Runtime.getRuntime().availableProcessors()), 4));
    Vertx v =
        IoTransport.vertx(
            new VertxOptions()
                .setEventLoopPoolSize(loops)
                .setWorkerPoolSize(1)
                .setInternalBlockingPoolSize(1)
                .setFileSystemOptions(
                    new FileSystemOptions()
                        .setFileCachingEnabled(false)
                        .setClassPathResolvingEnabled(false)),
            ioTransport);
    ExecutorService exec =
        Executors.newThreadPerTaskExecutor(Thread.ofVirtual().name("http-request-", 0).factory());
    int idleMillis = (int) Math.min(Integer.MAX_VALUE, Math.max(1L, requestTimeout.toMillis()));
    HttpServerOptions options =
        new HttpServerOptions()
            .setHost(host)
            .setPort(requestedPort)
            .setHttp2ClearTextEnabled(false)
            .setCompressionSupported(false)
            .setMaxHeaderSize(MAX_REQUEST_HEADER_BYTES)
            .setIdleTimeout(idleMillis)
            .setIdleTimeoutUnit(TimeUnit.MILLISECONDS);
    io.vertx.core.http.HttpServer s = createServer(v, options, dispatcher, exec);
    try {
      s.listen().toCompletionStage().toCompletableFuture().get(30, TimeUnit.SECONDS);
      if (loops > 1) {
        for (int i = 1; i < loops; i++) {
          io.vertx.core.http.HttpServer extra =
              createServer(v, new HttpServerOptions(options), dispatcher, exec);
          CompletableFuture<Void> listening = new CompletableFuture<>();
          ((VertxInternal) v)
              .createEventLoopContext()
              .runOnContext(
                  ignored ->
                      extra
                          .listen()
                          .onSuccess(listened -> listening.complete(null))
                          .onFailure(listening::completeExceptionally));
          listening.get(30, TimeUnit.SECONDS);
          extraServers.add(extra);
        }
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      extraServers.clear();
      exec.shutdown();
      closeQuietly(v);
      throw new IllegalStateException(
          "cannot listen on " + host + ":" + requestedPort + ": interrupted", e);
    } catch (ExecutionException | TimeoutException e) {
      extraServers.clear();
      exec.shutdown();
      closeQuietly(v);
      Throwable cause = e instanceof ExecutionException && e.getCause() != null ? e.getCause() : e;
      throw new IllegalStateException(
          "cannot listen on " + host + ":" + requestedPort + ": " + rootMessage(cause), cause);
    }
    this.vertx = v;
    this.server = s;
    this.executor = exec;
    this.boundPort = s.actualPort();
    LOG.info(
        "HTTP server listening on {}:{} (event_loops={}, transport={})",
        host,
        this.boundPort,
        loops,
        ioTransport);
  }

  private io.vertx.core.http.HttpServer createServer(
      Vertx v, HttpServerOptions options, Dispatcher dispatcher, ExecutorService exec) {
    io.vertx.core.http.HttpServer s = v.createHttpServer(options);
    if (maxConnections > 0) {
      s.connectionHandler(
          conn -> {
            if (activeConnections.incrementAndGet() > maxConnections) {
              activeConnections.decrementAndGet();
              conn.close();
              return;
            }
            conn.closeHandler(ignored -> activeConnections.decrementAndGet());
          });
    }
    s.invalidRequestHandler(HttpServer::handleInvalidRequest);
    s.requestHandler(req -> handleRequest(req, dispatcher, v, exec));
    return s;
  }

  /** Stops accepting, lets in-flight requests finish up to the grace period, then stops. */
  public void stop() {
    if (draining.compareAndSet(false, true)) {
      runBeforeDrain();
    }
    io.vertx.core.http.HttpServer s = server;
    Vertx v = vertx;
    ExecutorService exec = executor;
    if (s == null || v == null) {
      return;
    }
    List<Future<Void>> shutdownFutures = new ArrayList<>(1 + extraServers.size());
    shutdownFutures.add(s.shutdown(shutdownGrace));
    for (io.vertx.core.http.HttpServer extra : extraServers) {
      shutdownFutures.add(extra.shutdown(shutdownGrace));
    }
    extraServers.clear();
    long deadline = clock.nanos() + shutdownGrace.toNanos();
    while (!inFlight.isEmpty() && clock.nanos() < deadline) {
      LockSupport.parkNanos(5_000_000L);
    }
    if (!inFlight.isEmpty()) {
      LOG.warn(
          "{} request(s) still running after the {} grace period; interrupting",
          inFlight.size(),
          shutdownGrace);
      for (Thread t : inFlight) {
        t.interrupt();
      }
    }
    try {
      Future.all(shutdownFutures).toCompletionStage().toCompletableFuture().get(5, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (ExecutionException | TimeoutException e) {
      LOG.warn("error stopping the HTTP server", e);
    }
    if (exec != null) {
      exec.shutdown();
    }
    closeQuietly(v);
    server = null;
    vertx = null;
    executor = null;
    boundPort = -1;
  }

  private void runBeforeDrain() {
    for (Runnable action : beforeDrain) {
      try {
        action.run();
      } catch (RuntimeException e) {
        LOG.warn("a before-drain action failed; the shutdown goes on", e);
      }
    }
  }

  private static void closeQuietly(Vertx v) {
    try {
      v.close().toCompletionStage().toCompletableFuture().get(10, TimeUnit.SECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } catch (ExecutionException | TimeoutException e) {
      LOG.warn("error closing Vert.x", e);
    }
  }

  private static String rootMessage(Throwable t) {
    Throwable r = t;
    while (r.getCause() != null && r.getCause() != r) {
      r = r.getCause();
    }
    String m = r.getMessage();
    return m == null ? r.getClass().getSimpleName() : m;
  }

  // ---- request handling ------------------------------------------------------------------

  /** Runs on the Vert.x event loop: extracts request head, pauses body, dispatches to a VT. */
  private void handleRequest(
      HttpServerRequest request, Dispatcher dispatcher, Vertx v, ExecutorService exec) {
    if (draining.get()) {
      HttpServerResponse resp = request.response();
      if (!resp.ended() && !resp.closed()) {
        resp.setStatusCode(503)
            .putHeader("Content-Type", "application/json")
            .putHeader("Connection", "close")
            .putHeader("X-Content-Type-Options", "nosniff")
            .putHeader("Content-Length", Integer.toString(DRAINING_BODY.length))
            .end(Buffer.buffer(DRAINING_BODY))
            .onComplete(ar -> request.connection().close());
      }
      return;
    }
    Context requestContext = v.getOrCreateContext();
    String methodName = request.method().name();
    long contentLength = parseContentLength(request.getHeader("Content-Length"));
    boolean bodyless =
        ("GET".equals(methodName) || "HEAD".equals(methodName))
            && contentLength <= 0
            && request.getHeader("Transfer-Encoding") == null;
    @Nullable VertxBodyInputStream vertxBody =
        bodyless ? null : VertxBodyInputStream.attach(requestContext, request);
    InputStream body = vertxBody != null ? vertxBody : InputStream.nullInputStream();
    String uri = request.uri();
    String rawPath;
    @Nullable String rawQuery;
    int q = uri.indexOf('?');
    if (q >= 0) {
      rawPath = uri.substring(0, q);
      rawQuery = uri.substring(q + 1);
    } else {
      rawPath = uri;
      rawQuery = null;
    }
    Map<String, List<String>> headers = new LinkedHashMap<>();
    for (Map.Entry<String, String> entry : request.headers()) {
      String k = entry.getKey();
      String val = entry.getValue();
      List<String> existing = headers.get(k);
      if (existing == null) {
        headers.put(k, List.of(val));
      } else if (existing.size() == 1) {
        List<String> multi = new ArrayList<>(2);
        multi.add(existing.getFirst());
        multi.add(val);
        headers.put(k, multi);
      } else {
        existing.add(val);
      }
    }
    String protocol = protocolString(request.version());
    @Nullable String remoteAddress = remoteAddress(request);

    exec.execute(
        () -> {
          Thread self = Thread.currentThread();
          inFlight.add(self);
          try {
            Response out =
                respond(
                    dispatcher,
                    methodName,
                    rawPath,
                    rawQuery,
                    headers,
                    body,
                    contentLength,
                    protocol,
                    remoteAddress);
            write(out, request, requestContext);
          } catch (Throwable t) {
            LOG.debug("request processing failed", t);
            requestContext.runOnContext(
                ignored -> {
                  HttpServerResponse resp = request.response();
                  if (!resp.headWritten() && !resp.ended() && !resp.closed()) {
                    byte[] err =
                        "{\"error\":\"INTERNAL\",\"message\":\"internal error\"}"
                            .getBytes(StandardCharsets.UTF_8);
                    resp.headers().clear(); // those of the answer that failed
                    resp.setChunked(false)
                        .setStatusCode(500)
                        .putHeader("Content-Type", "application/json")
                        .putHeader("X-Content-Type-Options", "nosniff")
                        .putHeader("Content-Length", Integer.toString(err.length))
                        .end(BufferInternal.buffer(Unpooled.wrappedBuffer(err)));
                  } else {
                    request.connection().close();
                  }
                });
          } finally {
            if (vertxBody != null) {
              vertxBody.close();
            }
            inFlight.remove(self);
            Thread.interrupted();
          }
        });
  }

  private Response respond(
      Dispatcher dispatcher,
      String methodName,
      String rawPath,
      @Nullable String rawQuery,
      Map<String, List<String>> headers,
      InputStream body,
      long contentLength,
      String protocol,
      @Nullable String remoteAddress) {
    if (draining.get()) {
      return HttpErrors.error(503, "UNAVAILABLE", "the server is shutting down")
          .header("Connection", "close")
          .header("X-Content-Type-Options", "nosniff");
    }
    Method method = Method.parse(methodName);
    if (method == null) {
      return HttpErrors.error(405, "METHOD_NOT_ALLOWED", "method not allowed")
          .header("Allow", "DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT")
          .header("X-Content-Type-Options", "nosniff");
    }
    RawRequest raw =
        new RawRequest(
            method,
            rawPath,
            rawQuery,
            headers,
            body,
            contentLength,
            maxBodyBytes,
            protocol,
            remoteAddress);
    Response response = dispatcher.handle(Request.of(raw));
    if (response.status() == 413) {
      response = response.header("Connection", "close");
    }
    return response;
  }

  private void write(Response out, HttpServerRequest request, Context requestContext)
      throws IOException {
    HttpServerResponse resp = request.response();
    boolean closeConnection =
        "close".equalsIgnoreCase(out.header("Connection")) || out.status() == 413;
    switch (out.body()) {
      case Response.Body.Empty e -> {
        boolean setZeroLength =
            out.status() != 204 && out.status() != 304 && out.header("Content-Length") == null;
        requestContext.runOnContext(
            ignored -> {
              if (resp.ended() || resp.closed()) {
                return;
              }
              applyHead(out, resp);
              if (setZeroLength) {
                resp.putHeader("Content-Length", "0");
              }
              Future<Void> done = resp.end();
              if (closeConnection) {
                closeAfter(done, request, requestContext);
              }
            });
      }
      case Response.Body.Bytes b -> {
        byte[] content = b.content();
        requestContext.runOnContext(
            ignored -> {
              if (resp.ended() || resp.closed()) {
                return;
              }
              applyHead(out, resp);
              resp.putHeader("Content-Length", Integer.toString(content.length));
              Future<Void> done =
                  resp.end(BufferInternal.buffer(Unpooled.wrappedBuffer(content)));
              if (closeConnection) {
                closeAfter(done, request, requestContext);
              }
            });
      }
      case Response.Body.Stream s -> {
        boolean hasLength = out.header("Content-Length") != null;
        awaitOnLoop(
            requestContext,
            () -> {
              if (resp.ended() || resp.closed()) {
                return Future.succeededFuture();
              }
              applyHead(out, resp);
              if (!hasLength) {
                resp.setChunked(true);
              }
              return Future.succeededFuture();
            },
            request,
            false);
        // A body that fails leaves the response without its end, so the client can tell it from a
        // complete one: the caller closes the connection, or answers 500 when nothing was sent yet.
        VertxResponseOutputStream os = new VertxResponseOutputStream(requestContext, resp);
        try {
          if (!out.writeBody(os)) {
            throw new IOException("client disconnected");
          }
          os.finish();
        } catch (IOException | RuntimeException | Error e) {
          if (!os.disconnected() && !Thread.currentThread().isInterrupted()) {
            LOG.error(
                "the body of a streamed response failed: {} {}", request.method(), request.path(), e);
          }
          throw e;
        }
        if (closeConnection) {
          requestContext.runOnContext(ignored -> request.connection().close());
        }
      }
    }
  }

  private static void applyHead(Response out, HttpServerResponse resp) {
    resp.setStatusCode(out.status());
    for (Response.Header h : out.headers()) {
      resp.headers().add(h.name(), h.value());
    }
  }

  private static void closeAfter(
      Future<Void> done, HttpServerRequest request, Context requestContext) {
    done.onComplete(
        ar -> {
          if (request.isEnded()) {
            request.connection().close();
          } else {
            requestContext.owner().setTimer(50, id -> request.connection().close());
          }
        });
  }

  private interface LoopAction {
    Future<Void> run();
  }

  private static void awaitOnLoop(
      Context requestContext,
      LoopAction action,
      HttpServerRequest request,
      boolean closeConnection)
      throws IOException {
    CompletableFuture<Void> done = new CompletableFuture<>();
    requestContext.runOnContext(
        ignored -> {
          try {
            action
                .run()
                .onComplete(
                    ar -> {
                      if (closeConnection) {
                        // Give the client a brief window to read an early response (such as 413
                        // before its request body finishes sending) so closing with unread socket
                        // bytes does not trigger a TCP RST that wipes the response.
                        if (request.isEnded()) {
                          request.connection().close();
                        } else {
                          requestContext.owner().setTimer(50, id -> request.connection().close());
                        }
                      }
                      if (ar.succeeded()) {
                        done.complete(null);
                      } else {
                        done.completeExceptionally(ar.cause());
                      }
                    });
          } catch (Throwable t) {
            done.completeExceptionally(t);
          }
        });
    try {
      done.get();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new java.io.InterruptedIOException("interrupted while writing the response");
    } catch (ExecutionException e) {
      Throwable cause = e.getCause();
      if (cause instanceof IOException io) {
        throw io;
      }
      throw new IOException("writing the response failed", cause);
    }
  }

  /**
   * Vert.x/Netty decoder errors (malformed requests, oversized request lines/headers) in the
   * platform envelope; no stack traces, always carrying {@code X-Content-Type-Options: nosniff}.
   */
  private static void handleInvalidRequest(HttpServerRequest request) {
    Throwable cause = request.decoderResult() != null ? request.decoderResult().cause() : null;
    String simple = cause != null ? cause.getClass().getSimpleName() : "";
    int status =
        switch (simple) {
          case "TooLongHttpLineException" -> 414;
          case "TooLongHttpHeaderException" -> 431;
          default -> 400;
        };
    String json = "{\"error\":\"VALIDATION\",\"message\":\"bad request\"}";
    byte[] bytes = json.getBytes(StandardCharsets.UTF_8);
    HttpServerResponse resp = request.response();
    if (!resp.ended() && !resp.closed()) {
      resp.setStatusCode(status)
          .putHeader("Content-Type", "application/json")
          .putHeader("X-Content-Type-Options", "nosniff")
          .putHeader("Connection", "close")
          .putHeader("Content-Length", Integer.toString(bytes.length))
          .end(Buffer.buffer(bytes))
          .onComplete(ar -> request.connection().close());
    }
  }

  private static long parseContentLength(@Nullable String header) {
    if (header == null || header.isEmpty()) {
      return -1L;
    }
    try {
      return Long.parseLong(header.trim());
    } catch (NumberFormatException e) {
      return -1L;
    }
  }

  private static String protocolString(HttpVersion version) {
    return switch (version) {
      case HTTP_1_0 -> "HTTP/1.0";
      case HTTP_1_1 -> "HTTP/1.1";
      case HTTP_2 -> "HTTP/2.0";
      case HTTP_3 -> "HTTP/3.0";
    };
  }

  /** The peer's IP address literal; never a header, never a name lookup. */
  private static @Nullable String remoteAddress(HttpServerRequest request) {
    SocketAddress address = request.remoteAddress();
    return address != null ? address.hostAddress() : null;
  }
}
