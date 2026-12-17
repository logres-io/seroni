package io.logres.seroni.http;

import io.logres.seroni.core.MonotonicClock;
import io.logres.seroni.metrics.Metrics;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.jspecify.annotations.Nullable;
import tools.jackson.core.JacksonException;

/**
 * Runs requests through the full pipeline in-process, with no socket. For the framework's own
 * tests and for applications' tests.
 *
 * <pre>{@code
 * TestClient client = TestClient.of(routes);
 * TestResponse r = client.get("/orders/7").header("X-Test", "1").send();
 * assertThat(r.status()).isEqualTo(200);
 * }</pre>
 */
public final class TestClient {

  private final Dispatcher dispatcher;
  private final long maxBodyBytes;
  private final Map<String, List<String>> defaultHeaders;
  private final boolean defaultSameOrigin;

  private TestClient(Dispatcher dispatcher, long maxBodyBytes) {
    this(dispatcher, maxBodyBytes, Map.of(), false);
  }

  private TestClient(
      Dispatcher dispatcher,
      long maxBodyBytes,
      Map<String, List<String>> defaultHeaders,
      boolean defaultSameOrigin) {
    this.dispatcher = dispatcher;
    this.maxBodyBytes = maxBodyBytes;
    this.defaultHeaders = defaultHeaders;
    this.defaultSameOrigin = defaultSameOrigin;
  }

  /**
   * A client for the routes, with no context resolver. Seals the routes.
   *
   * @param routes the routes
   * @return the client
   * @throws io.logres.seroni.core.StartupException when the routes are invalid
   */
  public static TestClient of(Routes routes) {
    return of(routes, null);
  }

  /**
   * A client for the routes. Seals the routes.
   *
   * @param routes the routes
   * @param resolver the context resolver, or null
   * @return the client
   * @throws io.logres.seroni.core.StartupException when the routes are invalid
   */
  public static TestClient of(Routes routes, @Nullable ContextResolver resolver) {
    return new TestClient(routes.compile(resolver, MonotonicClock.system()), 1_048_576L);
  }

  /**
   * A client for the routes that records the request metrics in {@code metrics}. Seals the routes.
   *
   * @param routes the routes
   * @param resolver the context resolver, or null
   * @param metrics where the request metrics go
   * @return the client
   * @throws io.logres.seroni.core.StartupException when the routes are invalid
   */
  public static TestClient of(
      Routes routes, @Nullable ContextResolver resolver, Metrics metrics) {
    return new TestClient(routes.compile(resolver, MonotonicClock.system(), metrics), 1_048_576L);
  }

  /**
   * A client for the routes whose requests are spans of {@code tracing}'s tracer, as they are
   * behind the server. Seals the routes.
   *
   * @param routes the routes
   * @param resolver the context resolver, or null
   * @param metrics where the request metrics go
   * @param tracing the tracer and what the request span needs beside it
   * @return the client
   * @throws io.logres.seroni.core.StartupException when the routes are invalid
   */
  public static TestClient of(
      Routes routes, @Nullable ContextResolver resolver, Metrics metrics, RequestTracing tracing) {
    return new TestClient(
        routes.compile(resolver, MonotonicClock.system(), metrics, tracing), 1_048_576L);
  }

  /**
   * Begins the drain, as the server does when shutdown starts: requests waiting on {@link
   * Request#drain()} (a concurrency limiter's queue) stop waiting.
   */
  public void beginDrain() {
    dispatcher.drain().begin();
  }

  /**
   * A client with another body limit.
   *
   * @param bytes the limit
   * @return a client sharing the same routes
   */
  public TestClient withMaxBodyBytes(long bytes) {
    return new TestClient(dispatcher, bytes, defaultHeaders, defaultSameOrigin);
  }

  /**
   * Returns a scoped client that sends the given session {@code Cookie}, {@code Accept:
   * application/json}, {@code Sec-Fetch-Mode: cors} on safe methods, and {@code Sec-Fetch-Site:
   * same-origin} on mutating methods automatically.
   *
   * @param cookie the {@code Cookie} header value (for example from {@code AuthTesting.cookie(...)})
   * @return a scoped client sharing the same routes
   */
  public TestClient withCookie(String cookie) {
    Map<String, List<String>> next = copyHeaders(defaultHeaders);
    next.put("Cookie", List.of(cookie));
    next.put("Accept", List.of("application/json"));
    return new TestClient(dispatcher, maxBodyBytes, next, true);
  }

  /**
   * Returns a scoped client that sends {@code Authorization: Bearer <token>} and {@code Accept:
   * application/json} on every request.
   *
   * @param token the bearer token
   * @return a scoped client sharing the same routes
   */
  public TestClient withBearer(String token) {
    Map<String, List<String>> next = copyHeaders(defaultHeaders);
    next.put("Authorization", List.of("Bearer " + token));
    next.put("Accept", List.of("application/json"));
    return new TestClient(dispatcher, maxBodyBytes, next, defaultSameOrigin);
  }

  /**
   * Returns a scoped client with an additional default header sent on every request.
   *
   * @param name header name
   * @param value header value
   * @return a scoped client sharing the same routes
   */
  public TestClient withHeader(String name, String value) {
    Map<String, List<String>> next = copyHeaders(defaultHeaders);
    next.computeIfAbsent(name, k -> new ArrayList<>()).add(value);
    return new TestClient(dispatcher, maxBodyBytes, next, defaultSameOrigin);
  }

  private static Map<String, List<String>> copyHeaders(Map<String, List<String>> src) {
    Map<String, List<String>> copy = new LinkedHashMap<>();
    src.forEach((k, v) -> copy.put(k, new ArrayList<>(v)));
    return copy;
  }

  /**
   * Starts a GET request.
   *
   * @param target the path, optionally with a query string
   * @return the request builder
   */
  public Call get(String target) {
    return request(Method.GET, target);
  }

  /**
   * Starts a POST request.
   *
   * @param target the path, optionally with a query string
   * @return the request builder
   */
  public Call post(String target) {
    return request(Method.POST, target);
  }

  /**
   * Starts a PUT request.
   *
   * @param target the path, optionally with a query string
   * @return the request builder
   */
  public Call put(String target) {
    return request(Method.PUT, target);
  }

  /**
   * Starts a PATCH request.
   *
   * @param target the path, optionally with a query string
   * @return the request builder
   */
  public Call patch(String target) {
    return request(Method.PATCH, target);
  }

  /**
   * Starts a DELETE request.
   *
   * @param target the path, optionally with a query string
   * @return the request builder
   */
  public Call delete(String target) {
    return request(Method.DELETE, target);
  }

  /**
   * Starts a request.
   *
   * @param method the method
   * @param target the path, optionally with a query string
   * @return the request builder
   */
  public Call request(Method method, String target) {
    return new Call(method, target);
  }

  /** A request being built. */
  public final class Call {
    private final Method method;
    private final String target;
    private final Map<String, List<String>> headers = new LinkedHashMap<>();
    private byte[] body = new byte[0];
    private String protocol = "HTTP/1.1";
    private long declaredLength = -2;
    private @Nullable String remoteAddress = "127.0.0.1";

    private Call(Method method, String target) {
      this.method = method;
      this.target = target;
      defaultHeaders.forEach((k, v) -> this.headers.put(k, new ArrayList<>(v)));
      if (defaultSameOrigin) {
        if (method == Method.GET || method == Method.HEAD || method == Method.OPTIONS) {
          header("Sec-Fetch-Mode", "cors");
        } else {
          header("Sec-Fetch-Site", "same-origin");
        }
      }
    }

    /** Marks the request as same-origin ({@code Sec-Fetch-Site: same-origin}) for CSRF checks. */
    public Call sameOrigin() {
      return header("Sec-Fetch-Site", "same-origin");
    }

    /**
     * Adds a header.
     *
     * @param name the name
     * @param value the value
     * @return this call
     */
    public Call header(String name, String value) {
      headers.computeIfAbsent(name, k -> new ArrayList<>()).add(value);
      return this;
    }

    /**
     * Sets a text body.
     *
     * @param text the body
     * @return this call
     */
    public Call body(String text) {
      this.body = text.getBytes(StandardCharsets.UTF_8);
      return this;
    }

    /**
     * Sets a JSON text body and {@code Content-Type: application/json}.
     *
     * @param json the JSON text
     * @return this call
     */
    public Call jsonBody(String json) {
      header("Content-Type", "application/json");
      return body(json);
    }

    /**
     * Encodes a value as the JSON body and sets {@code Content-Type: application/json}.
     *
     * @param value a record or map
     * @return this call
     */
    public Call jsonBody(Object value) {
      try {
        return jsonBody(Json.mapper().writeValueAsString(value));
      } catch (JacksonException e) {
        throw new IllegalArgumentException(e);
      }
    }

    /**
     * Sets the protocol the request claims.
     *
     * @param value for example {@code HTTP/1.0}
     * @return this call
     */
    public Call protocol(String value) {
      this.protocol = value;
      return this;
    }

    /**
     * Sets the peer address the request comes from; the default is {@code 127.0.0.1}.
     *
     * @param value an IP address literal, or null for unknown
     * @return this call
     */
    public Call remoteAddress(@Nullable String value) {
      this.remoteAddress = value;
      return this;
    }

    /**
     * Declares a {@code Content-Length} that differs from the body, for limit tests.
     *
     * @param length the declared length
     * @return this call
     */
    public Call declaredLength(long length) {
      this.declaredLength = length;
      return this;
    }

    /**
     * Sends the request and reads the whole response.
     *
     * @return the response
     */
    public TestResponse send() {
      int q = target.indexOf('?');
      String path = q < 0 ? target : target.substring(0, q);
      String query = q < 0 ? null : target.substring(q + 1);
      RawRequest raw =
          new RawRequest(
              method,
              path,
              query,
              headers,
              new ByteArrayInputStream(body),
              declaredLength == -2 ? body.length : declaredLength,
              maxBodyBytes,
              protocol,
              remoteAddress);
      Response response = dispatcher.handle(Request.of(raw));
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      try {
        response.writeBody(out);
      } catch (IOException e) {
        throw new UncheckedIOException(e);
      }
      return new TestResponse(response.status(), response.headers(), out.toByteArray());
    }
  }
}
