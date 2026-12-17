package io.logres.seroni.httpclient;

import java.net.URI;
import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;
import tools.jackson.databind.ObjectMapper;

/**
 * One consumed service (http-client contract, section 2).
 *
 * @param name {@code [a-z][a-z0-9-]*}, for logs and metrics
 * @param baseUrl absolute http(s), a host, no user info, query or fragment; its path is a prefix
 * @param connectTimeout how long a connection may take
 * @param requestTimeout how long one attempt may take, body included
 * @param maxResponseBytes the largest response body accepted, 1 B to 1 GiB
 * @param retry when requests are sent again
 * @param auth how requests authenticate
 * @param defaultHeaders headers on every request
 * @param mapper reads and writes JSON bodies
 * @param observer told about every finished attempt
 * @param circuitBreaker when the service's circuit breaker opens and closes; {@link
 *     CircuitBreakerPolicy#none()} (no breaker) unless set
 * @param circuitObserver told the breaker's state changes and refusals
 * @param tracing makes a span of every attempt and gives it its trace headers; {@link
 *     ClientTracing#NONE} unless set
 */
public record ServiceOptions(
    String name,
    URI baseUrl,
    Duration connectTimeout,
    Duration requestTimeout,
    long maxResponseBytes,
    RetryPolicy retry,
    Auth auth,
    Map<String, String> defaultHeaders,
    ObjectMapper mapper,
    ClientObserver observer,
    CircuitBreakerPolicy circuitBreaker,
    CircuitObserver circuitObserver,
    ClientTracing tracing) {

  private static final Pattern NAME = Pattern.compile("[a-z][a-z0-9-]*");
  static final long MAX_RESPONSE_LIMIT = 1L << 30;

  /** Checks every value. */
  public ServiceOptions {
    if (name.length() > 100 || !NAME.matcher(name).matches()) {
      throw new IllegalArgumentException("service name must match [a-z][a-z0-9-]*");
    }
    String scheme = baseUrl.getScheme();
    if (!baseUrl.isAbsolute()
        || scheme == null
        || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))
        || baseUrl.getHost() == null
        || baseUrl.getRawUserInfo() != null
        || baseUrl.getRawQuery() != null
        || baseUrl.getRawFragment() != null) {
      throw new IllegalArgumentException(
          "service " + name + ": base URL must be absolute http(s) with a host and no user info, query or fragment");
    }
    if (!connectTimeout.isPositive() || !requestTimeout.isPositive()) {
      throw new IllegalArgumentException("service " + name + ": timeouts must be positive");
    }
    if (maxResponseBytes < 1 || maxResponseBytes > MAX_RESPONSE_LIMIT) {
      throw new IllegalArgumentException("service " + name + ": maxResponseBytes must be 1 to 1 GiB");
    }
    Map<String, String> copy = new LinkedHashMap<>();
    for (Map.Entry<String, String> e : defaultHeaders.entrySet()) {
      Headers.check(e.getKey(), e.getValue());
      copy.put(e.getKey(), e.getValue());
    }
    defaultHeaders = Collections.unmodifiableMap(copy);
  }

  /**
   * The options of before the circuit breaker existed: no breaker, no circuit observer.
   *
   * @param name the service name
   * @param baseUrl the base URL
   * @param connectTimeout how long a connection may take
   * @param requestTimeout how long one attempt may take
   * @param maxResponseBytes the largest response body accepted
   * @param retry the retry policy
   * @param auth the auth strategy
   * @param defaultHeaders headers on every request
   * @param mapper the JSON mapper
   * @param observer told about every finished attempt
   */
  public ServiceOptions(
      String name,
      URI baseUrl,
      Duration connectTimeout,
      Duration requestTimeout,
      long maxResponseBytes,
      RetryPolicy retry,
      Auth auth,
      Map<String, String> defaultHeaders,
      ObjectMapper mapper,
      ClientObserver observer) {
    this(
        name, baseUrl, connectTimeout, requestTimeout, maxResponseBytes, retry, auth, defaultHeaders, mapper, observer,
        CircuitBreakerPolicy.UNSET, CircuitObserver.NONE);
  }

  /**
   * The options of before attempts were traced: no tracing.
   *
   * @param name the service name
   * @param baseUrl the base URL
   * @param connectTimeout how long a connection may take
   * @param requestTimeout how long one attempt may take
   * @param maxResponseBytes the largest response body accepted
   * @param retry the retry policy
   * @param auth the auth strategy
   * @param defaultHeaders headers on every request
   * @param mapper the JSON mapper
   * @param observer told about every finished attempt
   * @param circuitBreaker the breaker's policy
   * @param circuitObserver told the breaker's state changes and refusals
   */
  public ServiceOptions(
      String name,
      URI baseUrl,
      Duration connectTimeout,
      Duration requestTimeout,
      long maxResponseBytes,
      RetryPolicy retry,
      Auth auth,
      Map<String, String> defaultHeaders,
      ObjectMapper mapper,
      ClientObserver observer,
      CircuitBreakerPolicy circuitBreaker,
      CircuitObserver circuitObserver) {
    this(
        name, baseUrl, connectTimeout, requestTimeout, maxResponseBytes, retry, auth, defaultHeaders, mapper, observer,
        circuitBreaker, circuitObserver, ClientTracing.NONE);
  }

  /**
   * A copy whose attempts are traced by {@code value}.
   *
   * @param value makes a span of every attempt
   * @return the copy
   */
  public ServiceOptions withTracing(ClientTracing value) {
    return new ServiceOptions(
        name, baseUrl, connectTimeout, requestTimeout, maxResponseBytes, retry, auth, defaultHeaders, mapper, observer,
        circuitBreaker, circuitObserver, value);
  }

  /**
   * Whether a circuit breaker policy was set (even {@link CircuitBreakerPolicy#none()}). An adapter
   * that turns the breaker on by default uses it to tell "not said" from "off".
   *
   * @return true when {@link Builder#circuitBreaker} was called
   */
  public boolean circuitBreakerSet() {
    return !circuitBreaker.isUnset();
  }

  /**
   * Starts options with the defaults: connect 5 s, request 30 s, 10 MiB, {@link
   * RetryPolicy#defaults()}, no auth, the framework's tolerant JSON mapper, no observer, no circuit
   * breaker.
   *
   * @param name the service name
   * @param baseUrl the base URL
   * @return a builder
   */
  public static Builder builder(String name, URI baseUrl) {
    return new Builder(name, baseUrl);
  }

  /** Builds {@link ServiceOptions}. */
  public static final class Builder {
    private final String name;
    private final URI baseUrl;
    private Duration connectTimeout = Duration.ofSeconds(5);
    private Duration requestTimeout = Duration.ofSeconds(30);
    private long maxResponseBytes = 10L * 1024 * 1024;
    private RetryPolicy retry = RetryPolicy.defaults();
    private Auth auth = Auth.none();
    private final Map<String, String> headers = new LinkedHashMap<>();
    private ObjectMapper mapper = JsonMapping.tolerant();
    private ClientObserver observer = ClientObserver.NONE;
    private CircuitBreakerPolicy circuitBreaker = CircuitBreakerPolicy.UNSET;
    private CircuitObserver circuitObserver = CircuitObserver.NONE;
    private ClientTracing tracing = ClientTracing.NONE;

    private Builder(String name, URI baseUrl) {
      this.name = name;
      this.baseUrl = baseUrl;
    }

    /**
     * Sets the connect timeout.
     *
     * @param value positive
     * @return this builder
     */
    public Builder connectTimeout(Duration value) {
      this.connectTimeout = value;
      return this;
    }

    /**
     * Sets the per-attempt timeout.
     *
     * @param value positive
     * @return this builder
     */
    public Builder requestTimeout(Duration value) {
      this.requestTimeout = value;
      return this;
    }

    /**
     * Sets the largest response body accepted.
     *
     * @param value 1 B to 1 GiB
     * @return this builder
     */
    public Builder maxResponseBytes(long value) {
      this.maxResponseBytes = value;
      return this;
    }

    /**
     * Sets the retry policy.
     *
     * @param value the policy
     * @return this builder
     */
    public Builder retry(RetryPolicy value) {
      this.retry = value;
      return this;
    }

    /**
     * Sets the auth strategy.
     *
     * @param value the strategy
     * @return this builder
     */
    public Builder auth(Auth value) {
      this.auth = value;
      return this;
    }

    /**
     * Adds a header sent on every request.
     *
     * @param name the name
     * @param value the value, without CR or LF
     * @return this builder
     */
    public Builder header(String name, String value) {
      this.headers.put(name, value);
      return this;
    }

    /**
     * Replaces the JSON mapper.
     *
     * @param value the mapper
     * @return this builder
     */
    public Builder mapper(ObjectMapper value) {
      this.mapper = value;
      return this;
    }

    /**
     * Sets the observer of attempts.
     *
     * @param value the observer
     * @return this builder
     */
    public Builder observer(ClientObserver value) {
      this.observer = value;
      return this;
    }

    /**
     * Sets the circuit breaker policy (resilience contract, section 1). The library's default is
     * {@link CircuitBreakerPolicy#none()}: no breaker.
     *
     * @param value the policy
     * @return this builder
     */
    public Builder circuitBreaker(CircuitBreakerPolicy value) {
      this.circuitBreaker = value;
      return this;
    }

    /**
     * Sets the observer of the breaker's state changes and refusals.
     *
     * @param value the observer
     * @return this builder
     */
    public Builder circuitObserver(CircuitObserver value) {
      this.circuitObserver = value;
      return this;
    }

    /**
     * Sets what makes a span of every attempt. The framework adapter sets its own.
     *
     * @param value the tracing
     * @return this builder
     */
    public Builder tracing(ClientTracing value) {
      this.tracing = value;
      return this;
    }

    /**
     * Builds and checks the options.
     *
     * @return the options
     */
    public ServiceOptions build() {
      return new ServiceOptions(
          name, baseUrl, connectTimeout, requestTimeout, maxResponseBytes, retry, auth, headers, mapper, observer,
          circuitBreaker, circuitObserver, tracing);
    }
  }
}
