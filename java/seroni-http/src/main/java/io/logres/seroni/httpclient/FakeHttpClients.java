package io.logres.seroni.httpclient;

import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Function;
import java.util.function.Predicate;
import org.jspecify.annotations.Nullable;
import tools.jackson.databind.ObjectMapper;

/**
 * In-memory outbound HTTP fake for testing services built on {@link HttpClients} without starting
 * Vert.x or touching the live network.
 *
 * <p>Stray requests are refused by default: any request that does not match a stub fails with a
 * {@link HttpClientException.Kind#CONNECT} error so tests never silently hit external hosts.
 */
public final class FakeHttpClients {

  private static final ObjectMapper JSON = new ObjectMapper();

  /**
   * One outbound HTTP attempt recorded by {@link FakeHttpClients}.
   *
   * @param method the HTTP method
   * @param uri the full resolved URI
   * @param path the raw path component
   * @param headers the request headers (original casing preserved)
   * @param body the request body bytes (empty when absent)
   */
  public record RecordedRequest(
      RequestMethod method,
      URI uri,
      String path,
      Map<String, List<String>> headers,
      byte[] body) {

    /** Copies collections and body defensively. */
    public RecordedRequest {
      Map<String, List<String>> copy = new LinkedHashMap<>();
      headers.forEach((k, v) -> copy.put(k, List.copyOf(v)));
      headers = Map.copyOf(copy);
      body = body.clone();
    }

    /** Returns the first value of the named header (case-insensitive), or null when absent. */
    public @Nullable String header(String name) {
      for (Map.Entry<String, List<String>> e : headers.entrySet()) {
        if (e.getKey().equalsIgnoreCase(name) && !e.getValue().isEmpty()) {
          return e.getValue().getFirst();
        }
      }
      return null;
    }

    /** Returns the body decoded as UTF-8. */
    public String bodyText() {
      return new String(body, StandardCharsets.UTF_8);
    }
  }

  /**
   * Simulated response or transport failure returned by a stub handler.
   *
   * @param status HTTP status code (ignored when {@code failureKind} is non-null)
   * @param headers response headers (normalized to lowercase on return)
   * @param body response body bytes
   * @param failureKind non-null to simulate a transport failure instead of an HTTP response
   */
  public record FakeResponse(
      int status,
      Map<String, List<String>> headers,
      byte[] body,
      HttpClientException.@Nullable Kind failureKind) {

    /** Copies collections and body defensively. */
    public FakeResponse {
      Map<String, List<String>> copy = new LinkedHashMap<>();
      headers.forEach((k, v) -> copy.put(k.toLowerCase(Locale.ROOT), List.copyOf(v)));
      headers = Map.copyOf(copy);
      body = body.clone();
    }

    /** Empty response with the given HTTP status. */
    public static FakeResponse status(int status) {
      return new FakeResponse(status, Map.of(), new byte[0], null);
    }

    /** Plain-text response with {@code text/plain; charset=utf-8}. */
    public static FakeResponse text(int status, String body) {
      return new FakeResponse(
          status,
          Map.of("content-type", List.of("text/plain; charset=utf-8")),
          body.getBytes(StandardCharsets.UTF_8),
          null);
    }

    /** JSON response serialized with Jackson and {@code application/json}. */
    public static FakeResponse json(int status, Object body) {
      byte[] bytes = JSON.writeValueAsBytes(body);
      return new FakeResponse(
          status, Map.of("content-type", List.of("application/json")), bytes, null);
    }

    /** Simulates a failed TCP connection (triggers retries and circuit breaker failure counting). */
    public static FakeResponse failedConnection() {
      return new FakeResponse(0, Map.of(), new byte[0], HttpClientException.Kind.CONNECT);
    }
  }

  private record Stub(
      @Nullable RequestMethod method, String pattern, Function<RecordedRequest, FakeResponse> handler) {}

  private final Object lock = new Object();
  private final List<Stub> stubs = new ArrayList<>();
  private final List<RecordedRequest> recorded = new ArrayList<>();
  private boolean allowUnmatched;
  private int unmatchedStatus = 200;

  private FakeHttpClients() {}

  /** Creates a fake that refuses any unmatched outbound request by default. */
  public static FakeHttpClients create() {
    return new FakeHttpClients();
  }

  /** Allows unmatched requests to return {@code status} instead of failing. */
  public FakeHttpClients allowUnmatched(int status) {
    synchronized (lock) {
      this.allowUnmatched = true;
      this.unmatchedStatus = status;
    }
    return this;
  }

  /** Refuses unmatched outbound requests (the default). */
  public FakeHttpClients preventStrayRequests() {
    synchronized (lock) {
      this.allowUnmatched = false;
    }
    return this;
  }

  /**
   * Registers a stub handler for {@code method} (null matches any method) and URL/path {@code
   * pattern} (supports {@code *} wildcards). Matched in registration order.
   */
  public FakeHttpClients on(
      @Nullable RequestMethod method,
      String pattern,
      Function<RecordedRequest, FakeResponse> handler) {
    synchronized (lock) {
      stubs.add(new Stub(method, pattern, handler));
    }
    return this;
  }

  /** Stubs matching requests with an empty response of {@code status}. */
  public FakeHttpClients onStatus(@Nullable RequestMethod method, String pattern, int status) {
    FakeResponse resp = FakeResponse.status(status);
    return on(method, pattern, ignored -> resp);
  }

  /** Stubs matching requests with a JSON response. */
  public FakeHttpClients onJson(
      @Nullable RequestMethod method, String pattern, int status, Object body) {
    FakeResponse resp = FakeResponse.json(status, body);
    return on(method, pattern, ignored -> resp);
  }

  /** Stubs matching requests with a plain-text response. */
  public FakeHttpClients onText(
      @Nullable RequestMethod method, String pattern, int status, String body) {
    FakeResponse resp = FakeResponse.text(status, body);
    return on(method, pattern, ignored -> resp);
  }

  /**
   * Serves {@code responses} in order on successive matching requests (useful for retry and
   * circuit-breaker tests). Fails as a stray request once exhausted.
   */
  public FakeHttpClients onSequence(
      @Nullable RequestMethod method, String pattern, FakeResponse... responses) {
    List<FakeResponse> list = Arrays.asList(responses);
    AtomicInteger cursor = new AtomicInteger();
    return on(
        method,
        pattern,
        req -> {
          int idx = cursor.getAndIncrement();
          if (idx >= list.size()) {
            return FakeResponse.failedConnection();
          }
          return list.get(idx);
        });
  }

  /** Returns an {@link HttpClients} engine backed by this fake with default settings. */
  public HttpClients engine() {
    return engine(HttpClients.Settings.defaults());
  }

  /** Returns an {@link HttpClients} engine backed by this fake with custom settings. */
  public HttpClients engine(HttpClients.Settings settings) {
    return HttpClients.withExchange(settings, new FakeExchange());
  }

  /** Returns an immutable snapshot of every outbound attempt observed so far. */
  public List<RecordedRequest> recorded() {
    synchronized (lock) {
      return List.copyOf(recorded);
    }
  }

  /** Throws {@link AssertionError} unless at least one recorded request matches {@code predicate}. */
  public void assertSent(Predicate<RecordedRequest> predicate) {
    List<RecordedRequest> snap = recorded();
    if (snap.stream().noneMatch(predicate)) {
      throw new AssertionError(
          "FakeHttpClients: no recorded request matched predicate (recorded " + snap.size() + ")");
    }
  }

  /** Throws {@link AssertionError} if any recorded request matches {@code predicate}. */
  public void assertNotSent(Predicate<RecordedRequest> predicate) {
    for (RecordedRequest r : recorded()) {
      if (predicate.test(r)) {
        throw new AssertionError(
            "FakeHttpClients: unexpected request matched predicate: " + r.method() + " " + r.uri());
      }
    }
  }

  /** Throws {@link AssertionError} unless exactly {@code count} requests were recorded. */
  public void assertSentCount(int count) {
    int actual = recorded().size();
    if (actual != count) {
      throw new AssertionError(
          "FakeHttpClients: expected " + count + " recorded requests, got " + actual);
    }
  }

  /** Throws {@link AssertionError} if any outbound request was recorded. */
  public void assertNothingSent() {
    assertSentCount(0);
  }

  private final class FakeExchange implements Exchange {
    @Override
    public Transport.Incoming exchange(Transport.Outgoing out) throws Transport.Failure {
      byte[] body = out.body() == null ? new byte[0] : out.body();
      RecordedRequest rec =
          new RecordedRequest(out.method(), out.target(), out.target().getRawPath(), out.headers(), body);

      Function<RecordedRequest, FakeResponse> matched = null;
      boolean allow;
      int fallbackStatus;
      synchronized (lock) {
        recorded.add(rec);
        for (Stub s : stubs) {
          if ((s.method() == null || s.method() == rec.method())
              && matchPattern(s.pattern(), rec.uri())) {
            matched = s.handler();
            break;
          }
        }
        allow = allowUnmatched;
        fallbackStatus = unmatchedStatus;
      }

      FakeResponse resp;
      if (matched != null) {
        resp = matched.apply(rec);
      } else if (allow) {
        resp = FakeResponse.status(fallbackStatus);
      } else {
        throw new Transport.Failure(
            HttpClientException.Kind.CONNECT,
            new IllegalStateException(
                "FakeHttpClients: unexpected outbound HTTP request "
                    + rec.method()
                    + " "
                    + rec.uri()));
      }

      if (resp.failureKind() != null) {
        throw new Transport.Failure(resp.failureKind(), null);
      }
      if (resp.body().length > out.maxBytes()) {
        throw new Transport.Failure(HttpClientException.Kind.RESPONSE_TOO_LARGE, null);
      }
      return new Transport.Incoming(resp.status(), resp.headers(), resp.body());
    }

    @Override
    public void close() {}
  }

  private static boolean matchPattern(String pattern, URI uri) {
    if ("*".equals(pattern)) {
      return true;
    }
    String path = uri.getRawPath() == null ? "" : uri.getRawPath();
    if (pattern.startsWith("/")) {
      return wildcardMatch(pattern, path);
    }
    String host = uri.getHost() == null ? "" : uri.getHost();
    String hostPath = uri.getPort() > 0 ? host + ":" + uri.getPort() + path : host + path;
    return wildcardMatch(pattern, uri.toString()) || wildcardMatch(pattern, hostPath);
  }

  private static boolean wildcardMatch(String pattern, String text) {
    String[] parts = pattern.split("\\*", -1);
    if (parts.length == 1) {
      return text.equals(pattern);
    }
    if (!text.startsWith(parts[0])) {
      return false;
    }
    int pos = parts[0].length();
    for (int i = 1; i < parts.length - 1; i++) {
      int found = text.indexOf(parts[i], pos);
      if (found < 0) {
        return false;
      }
      pos = found + parts[i].length();
    }
    String tail = parts[parts.length - 1];
    return text.endsWith(tail) && text.length() - tail.length() >= pos;
  }
}
