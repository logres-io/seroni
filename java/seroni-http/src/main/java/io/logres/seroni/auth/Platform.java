package io.logres.seroni.auth;

import java.io.IOException;
import java.io.InputStream;
import java.math.BigInteger;
import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.RSAPublicKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.time.Duration;
import java.time.Instant;
import java.time.InstantSource;
import java.util.Base64;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.StringJoiner;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.concurrent.locks.ReentrantLock;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;

/**
 * The platform as a relying party sees it (contract sections 5.1 and 5.2): its discovery document,
 * its signing keys, and form posts to its token endpoint. Only the server reads these; nothing a
 * token says is ever fetched.
 */
final class Platform implements Jwt.KeySource {

  private static final Logger LOG = LoggerFactory.getLogger(Platform.class);

  static final Duration KEYS_LAST = Duration.ofHours(1);
  static final Duration REFETCH_AT_MOST_EVERY = Duration.ofMinutes(1);
  static final Duration FIRST_READ_RETRY_AFTER = Duration.ofSeconds(5);
  private static final int MAX_BODY_BYTES = 1_048_576;
  private static final int MIN_MODULUS_BITS = 2048;

  /** What discovery says, checked. */
  record Discovery(URI authorizationEndpoint, URI tokenEndpoint, URI jwksUri, @Nullable URI endSessionEndpoint) {}

  /** A form post's answer. */
  record Answer(int status, @Nullable JsonNode json) {}

  private final String issuer;
  private final URI issuerUri;
  private final Duration timeout;
  private final InstantSource clock;
  private final boolean development;
  private final HttpClient http;
  private final ReentrantLock fetching = new ReentrantLock();

  private volatile @Nullable Discovery discovery;
  private volatile Map<String, Jwt.Key> keys = Map.of();
  private volatile @Nullable Instant keysFetchedAt;
  private volatile @Nullable Instant keysAttemptedAt;

  /**
   * @param development whether plain {@code http} endpoints are allowed ({@code APP_ENV} local or test)
   */
  Platform(URI issuer, Duration timeout, InstantSource clock, boolean development) {
    this.development = development;
    this.issuer = normalise(issuer);
    this.issuerUri = URI.create(this.issuer);
    this.timeout = timeout;
    this.clock = clock;
    this.http = HttpClient.newBuilder().connectTimeout(timeout).followRedirects(HttpClient.Redirect.NEVER).build();
  }

  /** The issuer without a trailing slash. */
  static String normalise(URI issuer) {
    String text = issuer.toString();
    while (text.endsWith("/")) {
      text = text.substring(0, text.length() - 1);
    }
    return text;
  }

  String issuer() {
    return issuer;
  }

  /** The checked discovery document; read once, a failed read is not kept. */
  Discovery discovery() throws PlatformUnavailableException {
    Discovery known = discovery;
    if (known != null) {
      return known;
    }
    return detached(() -> {
      fetching.lock();
      try {
        return discoveryUnlocked();
      } finally {
        fetching.unlock();
      }
    });
  }

  /**
   * Runs a shared read on its own thread, so the request that triggered it cannot cancel it for
   * everyone: when the caller is interrupted (a hung-up client) the read goes on and completes, and
   * the caller gets {@link PlatformUnavailableException} with its interrupt flag kept (security
   * review F1).
   */
  private static <T> T detached(Callable<T> read) throws PlatformUnavailableException {
    FutureTask<T> task = new FutureTask<>(read);
    Thread.ofVirtual().name("platform-read").start(task);
    try {
      return task.get();
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new PlatformUnavailableException("interrupted while waiting for the platform", e);
    } catch (ExecutionException e) {
      Throwable cause = e.getCause();
      if (cause instanceof PlatformUnavailableException p) {
        throw p;
      }
      if (cause instanceof RuntimeException r) {
        throw r;
      }
      throw new IllegalStateException(cause);
    }
  }

  private Discovery readDiscovery() throws PlatformUnavailableException {
    JsonNode doc = getJson(URI.create(issuer + "/.well-known/openid-configuration"));
    String declared = doc.path("issuer").asString("");
    if (!issuer.equals(declared)) {
      throw refusedDiscovery("its issuer is '" + declared + "', not the configured '" + issuer + "'");
    }
    URI authorize = endpoint(doc, "authorization_endpoint");
    if (!transportOk(authorize)) {
      throw refusedDiscovery("authorization_endpoint must be https");
    }
    URI token = endpoint(doc, "token_endpoint");
    URI jwks = endpoint(doc, "jwks_uri");
    if (!sameOrigin(token) || !sameOrigin(jwks)) {
      throw refusedDiscovery("token_endpoint and jwks_uri must be on the issuer's origin");
    }
    JsonNode methods = doc.path("code_challenge_methods_supported");
    if (methods.isArray()) {
      boolean s256 = false;
      for (JsonNode m : methods) {
        s256 |= "S256".equals(m.asString(""));
      }
      if (!s256) {
        throw refusedDiscovery("it does not support PKCE S256");
      }
    }
    URI end = endSessionEndpoint(doc.path("end_session_endpoint").asString(""));
    return new Discovery(authorize, token, jwks, end);
  }

  /** https, or http in development; never any other scheme (the browser is sent to this URL). */
  private boolean transportOk(URI uri) {
    String scheme = uri.getScheme();
    return "https".equalsIgnoreCase(scheme) || (development && "http".equalsIgnoreCase(scheme));
  }

  /** The end-session endpoint if it is usable (security review I1), else null with a WARN. */
  private @Nullable URI endSessionEndpoint(String value) {
    if (value.isEmpty()) {
      return null;
    }
    String why;
    URI end = null;
    try {
      end = URI.create(value);
      if (end.getScheme() == null || end.getHost() == null) {
        why = "it is not an absolute URL";
      } else if (!transportOk(end)) {
        why = "it must be https";
      } else if (end.getRawUserInfo() != null) {
        why = "it carries user-info";
      } else if (!sameOrigin(end)) {
        why = "it is not on the issuer's origin";
      } else {
        return end;
      }
    } catch (IllegalArgumentException e) {
      why = "it is not a URL";
    }
    LOG.warn("the platform's end_session_endpoint is ignored, so sign-out will not end the platform session: {}", why);
    return null;
  }

  private URI endpoint(JsonNode doc, String name) throws PlatformUnavailableException {
    String value = doc.path(name).asString("");
    if (value.isEmpty()) {
      throw refusedDiscovery("it names no " + name);
    }
    try {
      URI uri = URI.create(value);
      if (uri.getScheme() == null || uri.getHost() == null) {
        throw refusedDiscovery(name + " is not an absolute URL");
      }
      return uri;
    } catch (IllegalArgumentException e) {
      throw refusedDiscovery(name + " is not a URL");
    }
  }

  private boolean sameOrigin(URI uri) {
    return Objects.equals(uri.getScheme(), issuerUri.getScheme())
        && Objects.equals(uri.getHost(), issuerUri.getHost())
        && port(uri) == port(issuerUri);
  }

  private static int port(URI uri) {
    if (uri.getPort() >= 0) {
      return uri.getPort();
    }
    return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
  }

  private static PlatformUnavailableException refusedDiscovery(String why) {
    LOG.warn("the platform's discovery document is refused: {}", why);
    return new PlatformUnavailableException("the platform's discovery document is refused: " + why);
  }

  /**
   * The signing key with this id. Keys are read on first use, again after an hour, and again when
   * a token names an unknown key, at most once a minute; keys already read stay usable when a
   * later read fails.
   *
   * @return the key, or empty when the platform does not publish it
   * @throws PlatformUnavailableException when no keys have ever been read and they cannot be
   */
  @Override
  public Optional<Jwt.Key> key(String kid) throws PlatformUnavailableException {
    Instant now = clock.instant();
    Instant fetched = keysFetchedAt;
    if (fetched == null) {
      refreshKeys(true);
    } else if (!keys.containsKey(kid) || !now.isBefore(fetched.plus(KEYS_LAST))) {
      Instant attempted = keysAttemptedAt;
      if (attempted == null || !now.isBefore(attempted.plus(REFETCH_AT_MOST_EVERY))) {
        try {
          refreshKeys(false);
        } catch (PlatformUnavailableException e) {
          LOG.warn("the platform's keys could not be read again; keeping the {} already read: {}", keys.size(), e.getMessage());
        }
      }
    }
    return Optional.ofNullable(keys.get(kid));
  }

  private void refreshKeys(boolean firstTime) throws PlatformUnavailableException {
    detached(() -> {
      refreshKeysDetached(firstTime);
      return Boolean.TRUE;
    });
  }

  private void refreshKeysDetached(boolean firstTime) throws PlatformUnavailableException {
    fetching.lock();
    try {
      Instant now = clock.instant();
      if (firstTime && keysFetchedAt != null) {
        return;
      }
      Instant attempted = keysAttemptedAt;
      if (firstTime && attempted != null && now.isBefore(attempted.plus(FIRST_READ_RETRY_AFTER))) {
        // the platform is down and no key was ever read: do not call it on every request
        throw new PlatformUnavailableException("the platform's keys could not be read moments ago");
      }
      if (!firstTime && attempted != null && now.isBefore(attempted.plus(REFETCH_AT_MOST_EVERY))) {
        return;
      }
      keysAttemptedAt = now;
      Discovery d = discoveryUnlocked();
      JsonNode set = getJson(d.jwksUri());
      Map<String, Jwt.Key> read = new HashMap<>();
      for (JsonNode jwk : set.path("keys")) {
        Jwt.Key key = signingKey(jwk);
        if (key != null) {
          read.put(jwk.path("kid").asString(""), key);
        }
      }
      keys = Map.copyOf(read);
      keysFetchedAt = now;
    } finally {
      fetching.unlock();
    }
  }

  private Discovery discoveryUnlocked() throws PlatformUnavailableException {
    Discovery known = discovery;
    if (known == null) {
      known = readDiscovery();
      discovery = known;
    }
    return known;
  }

  /** One JWK of either kind (contract section 5.2), null when it is not kept. */
  static Jwt.@Nullable Key signingKey(JsonNode jwk) {
    switch (jwk.path("kty").asString("")) {
      case "RSA" -> {
        RSAPublicKey rsa = rsaKey(jwk);
        return rsa == null ? null : new Jwt.Key(Jwt.RS256, rsa);
      }
      case "AKP" -> {
        PublicKey pq = mlDsaKey(jwk);
        return pq == null ? null : new Jwt.Key(Jwt.ML_DSA_65, pq);
      }
      default -> {
        return null;
      }
    }
  }

  // SubjectPublicKeyInfo header of an ML-DSA-65 public key (OID 2.16.840.1.101.3.4.3.18), followed
  // by the 1952 raw key bytes: JDK 25 builds the key from the encoded form only.
  private static final byte[] ML_DSA_65_SPKI_PREFIX =
      HexFormat.of().parseHex("308207b2300b0609608648016503040312038207a100");

  /**
   * One AKP JWK: {@code alg} exactly ML-DSA-65 (required, never assumed), {@code use} absent or
   * sig, a non-empty kid, {@code pub} the base64url of exactly 1952 bytes, and no {@code priv}.
   */
  static @Nullable PublicKey mlDsaKey(JsonNode jwk) {
    JsonNode alg = jwk.path("alg");
    if (!alg.isString() || !alg.asString().equals(Jwt.ML_DSA_65)) {
      return null;
    }
    String use = jwk.path("use").asString("sig");
    String kid = jwk.path("kid").asString("");
    if (!use.equals("sig") || kid.isEmpty()) {
      return null;
    }
    if (jwk.has("priv")) {
      LOG.warn("ignored the platform key {}: it carries a private member", kid);
      return null;
    }
    try {
      String pub = jwk.path("pub").asString("");
      byte[] raw = pub.indexOf('=') >= 0 ? new byte[0] : Base64.getUrlDecoder().decode(pub);
      if (raw.length != Jwt.ML_DSA_65_PUBLIC_KEY_BYTES) {
        LOG.warn("ignored the platform key {}: it cannot be read", kid);
        return null;
      }
      byte[] spki = new byte[ML_DSA_65_SPKI_PREFIX.length + raw.length];
      System.arraycopy(ML_DSA_65_SPKI_PREFIX, 0, spki, 0, ML_DSA_65_SPKI_PREFIX.length);
      System.arraycopy(raw, 0, spki, ML_DSA_65_SPKI_PREFIX.length, raw.length);
      return KeyFactory.getInstance("ML-DSA-65").generatePublic(new X509EncodedKeySpec(spki));
    } catch (GeneralSecurityException | IllegalArgumentException ex) {
      LOG.warn("ignored the platform key {}: it cannot be read", kid);
      return null;
    }
  }

  static @Nullable RSAPublicKey rsaKey(JsonNode jwk) {
    if (!"RSA".equals(jwk.path("kty").asString(""))) {
      return null;
    }
    String use = jwk.path("use").asString("sig");
    String alg = jwk.path("alg").asString("RS256");
    String kid = jwk.path("kid").asString("");
    if (!use.equals("sig") || !alg.equals("RS256") || kid.isEmpty()) {
      return null;
    }
    try {
      BigInteger n = new BigInteger(1, Base64.getUrlDecoder().decode(jwk.path("n").asString("")));
      BigInteger e = new BigInteger(1, Base64.getUrlDecoder().decode(jwk.path("e").asString("")));
      if (n.bitLength() < MIN_MODULUS_BITS || e.signum() <= 0) {
        LOG.warn("ignored the platform key {}: modulus under {} bits or bad exponent", kid, MIN_MODULUS_BITS);
        return null;
      }
      return (RSAPublicKey) KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(n, e));
    } catch (GeneralSecurityException | IllegalArgumentException ex) {
      LOG.warn("ignored the platform key {}: it cannot be read", kid);
      return null;
    }
  }

  /** Posts a form; any status is returned, a body that is not JSON gives a null tree. */
  Answer postForm(URI uri, Map<String, String> form, @Nullable String authorization) throws PlatformUnavailableException {
    StringJoiner body = new StringJoiner("&");
    form.forEach((k, v) -> body.add(formEncode(k) + "=" + formEncode(v)));
    HttpRequest.Builder request =
        HttpRequest.newBuilder(uri)
            .timeout(timeout)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Accept", "application/json")
            .POST(HttpRequest.BodyPublishers.ofString(body.toString()));
    if (authorization != null) {
      request.header("Authorization", authorization);
    }
    HttpResponse<InputStream> response = send(request.build());
    byte[] bytes = read(response);
    try {
      JsonNode json = Records.MAPPER.readTree(bytes);
      return new Answer(response.statusCode(), json != null && json.isObject() ? json : null);
    } catch (JacksonException e) {
      return new Answer(response.statusCode(), null);
    }
  }

  private JsonNode getJson(URI uri) throws PlatformUnavailableException {
    HttpResponse<InputStream> response =
        send(HttpRequest.newBuilder(uri).timeout(timeout).header("Accept", "application/json").GET().build());
    byte[] bytes = read(response);
    if (response.statusCode() != 200) {
      throw new PlatformUnavailableException("GET " + uri.getPath() + " answered " + response.statusCode());
    }
    try {
      JsonNode json = Records.MAPPER.readTree(bytes);
      if (json == null || !json.isObject()) {
        throw new PlatformUnavailableException("GET " + uri.getPath() + " did not answer with a JSON object");
      }
      return json;
    } catch (JacksonException e) {
      throw new PlatformUnavailableException("GET " + uri.getPath() + " did not answer with JSON");
    }
  }

  private HttpResponse<InputStream> send(HttpRequest request) throws PlatformUnavailableException {
    try {
      return http.send(request, HttpResponse.BodyHandlers.ofInputStream());
    } catch (IOException e) {
      throw new PlatformUnavailableException(request.method() + " " + request.uri().getPath() + " failed: " + e.getClass().getSimpleName(), e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new PlatformUnavailableException("interrupted while calling the platform", e);
    }
  }

  private static byte[] read(HttpResponse<InputStream> response) throws PlatformUnavailableException {
    try (InputStream in = response.body()) {
      byte[] bytes = in.readNBytes(MAX_BODY_BYTES + 1);
      if (bytes.length > MAX_BODY_BYTES) {
        throw new PlatformUnavailableException("the platform's answer is over " + MAX_BODY_BYTES + " bytes");
      }
      return bytes;
    } catch (IOException e) {
      throw new PlatformUnavailableException("the platform's answer could not be read", e);
    }
  }

  static String formEncode(String value) {
    return URLEncoder.encode(value, StandardCharsets.UTF_8);
  }
}
