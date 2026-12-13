package io.flowcatalyst.framework.auth;

import io.flowcatalyst.framework.config.Config;
import io.flowcatalyst.framework.config.Secret;
import io.flowcatalyst.framework.config.Setting;
import io.flowcatalyst.framework.context.ApplicationCode;
import io.flowcatalyst.framework.core.Boot;
import io.flowcatalyst.framework.core.Declarer;
import io.flowcatalyst.framework.core.App;
import io.flowcatalyst.framework.http.Http;
import io.flowcatalyst.framework.http.HttpErrors;
import io.flowcatalyst.framework.http.Request;
import io.flowcatalyst.framework.http.Response;
import io.flowcatalyst.framework.http.RouteOptions;
import io.flowcatalyst.framework.http.Routes;
import io.flowcatalyst.framework.http.ratelimit.KeyResolver;
import io.flowcatalyst.framework.http.ratelimit.KeyResolvers;
import io.flowcatalyst.framework.http.ratelimit.MemoryRateLimiter;
import io.flowcatalyst.framework.http.ratelimit.RateLimit;
import io.flowcatalyst.framework.http.ratelimit.RateLimitPolicy;
import io.flowcatalyst.framework.pipeline.Middleware;
import java.net.URI;
import java.time.Duration;
import java.time.InstantSource;
import java.util.Arrays;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicBoolean;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Reading who a request is authenticated as, requiring permissions on routes, and linear Declare
 * &rarr; Build setup for OIDC sessions, bearer tokens, and field-worker DPoP authentication.
 */
public final class Auth {

  /** The module id. */
  public static final String ID = "auth";

  /** The platform's base URL, which is also the issuer of its tokens. */
  public static final Setting<URI> ISSUER =
      Setting.uri("auth.issuer").asRequired().describedAs("The FlowCatalyst platform's base URL; the issuer of its tokens.");

  /** The OAuth client id of the application's login client. */
  public static final Setting<String> CLIENT_ID =
      Setting.string("auth.client-id").asRequired().describedAs("The OAuth client id of this application's login client.");

  /** The login client's secret; unset for a PUBLIC client. */
  public static final Setting<Secret> CLIENT_SECRET =
      Setting.secret("auth.client-secret")
          .describedAs("The login client's secret for a CONFIDENTIAL client; leave unset for a PUBLIC client.");

  /** The application's public origin as browsers see it. */
  public static final Setting<URI> PUBLIC_BASE_URL =
      Setting.uri("auth.public-base-url")
          .asRequired()
          .describedAs("This application's public base URL, for example https://ingest.example.com.");

  /** The keys of the cookie session store. */
  public static final Setting<Secret> COOKIE_KEYS =
      Setting.secret("auth.cookie-keys")
          .describedAs("Keys that seal session cookies: <kid>:<base64url of 32 bytes>, comma-separated, the sealing key first.");

  private static final Logger LOG = LoggerFactory.getLogger(Auth.class);

  private Auth() {}

  /** Declares auth settings, operations, and {@code session} + {@code bearer} OpenAPI schemes. */
  public static void declare(App app) {
    declare(app, true, false);
  }

  /** Declares auth settings, operations, and OpenAPI security schemes. */
  public static void declare(App app, boolean bearer, boolean fieldWorkers) {
    Declarer d = app.module(ID);
    d.claimComponent("auth");
    d.declare(ISSUER);
    d.declare(CLIENT_ID);
    d.declare(CLIENT_SECRET);
    d.declare(PUBLIC_BASE_URL);
    d.declare(COOKIE_KEYS);
    AuthApi.declare(d, bearer, fieldWorkers);
  }

  /** Starts a linear builder for auth services (sessions, tokens, context resolver, routes). */
  public static Builder builder(Boot boot) {
    return new Builder(boot);
  }

  /** Built auth services returned by {@link Builder#build()}. */
  public static final class Service {
    private final PlatformTokens tokens;
    private final Sessions sessions;
    private final AuthContextResolver resolver;
    private final AuthRoutes routes;
    private final AuthContextResolver.@Nullable FieldAuth field;
    private final LoginFailureHandler loginFailure;
    private final @Nullable Middleware<Request, Response> rateLimit;
    private final boolean rateLimited;
    private final boolean provideResolver;
    private final InstantSource clock;
    private final String issuer;
    private final String environment;

    private Service(
        PlatformTokens tokens,
        Sessions sessions,
        AuthContextResolver resolver,
        AuthRoutes routes,
        AuthContextResolver.@Nullable FieldAuth field,
        LoginFailureHandler loginFailure,
        @Nullable Middleware<Request, Response> rateLimit,
        boolean rateLimited,
        boolean provideResolver,
        InstantSource clock,
        String issuer,
        String environment) {
      this.tokens = tokens;
      this.sessions = sessions;
      this.resolver = resolver;
      this.routes = routes;
      this.field = field;
      this.loginFailure = loginFailure;
      this.rateLimit = rateLimit;
      this.rateLimited = rateLimited;
      this.provideResolver = provideResolver;
      this.clock = clock;
      this.issuer = issuer;
      this.environment = environment;
    }

    InstantSource clock() {
      return clock;
    }

    String issuer() {
      return issuer;
    }

    String environment() {
      return environment;
    }

    AuthContextResolver.FieldAuth requireField() {
      AuthContextResolver.FieldAuth f = field;
      if (f == null) {
        throw new IllegalStateException(
            "field workers are not enabled: Auth.builder(boot).fieldWorkers(...)");
      }
      return f;
    }

    public PlatformTokens tokens() {
      return tokens;
    }

    public Sessions sessions() {
      return sessions;
    }

    public AuthContextResolver resolver() {
      return resolver;
    }

    public FieldTokens fieldTokens() {
      AuthContextResolver.FieldAuth f = field;
      if (f == null) {
        throw new IllegalStateException(
            "field workers are not enabled: Auth.builder(boot).fieldWorkers(...)");
      }
      return f.tokens();
    }

    /** Mounts {@code /auth/*} routes and sets the server's {@link io.flowcatalyst.framework.http.ContextResolver}. */
    public Service mount(Http.Server http) {
      mount(http.routes());
      if (provideResolver) {
        http.contextResolver(resolver);
      }
      return this;
    }

    /** Mounts {@code /auth/login}, {@code /auth/callback}, {@code /auth/session}, {@code /auth/logout}. */
    public Service mount(Routes routes) {
      Routes own = routes.forModule(ID);
      own.use(new AuthMiddleware(loginFailure));
      Middleware<Request, Response> limit = rateLimit;
      if (limit == null && rateLimited) {
        limit =
            RateLimit.by(
                    MemoryRateLimiter.create("auth", new RateLimitPolicy(20, Duration.ofMinutes(1), 20)),
                    warnOnForwardedFor(KeyResolvers.clientAddress()))
                .build();
      }
      RouteOptions publicRoutes =
          limit == null ? RouteOptions.none() : RouteOptions.none().with(limit);
      own.get("/auth/login", this.routes::login, publicRoutes);
      own.get("/auth/callback", this.routes::callback, publicRoutes);
      own.bind(AuthApi.SESSION, this.routes::session);
      own.bind(AuthApi.LOGOUT, this.routes::logout);
      return this;
    }
  }

  /** Linear builder for {@link Service}. */
  public static final class Builder {
    private final Boot boot;
    private @Nullable SessionStore sessionStore;
    private boolean cookieSessions;
    private Duration idleTimeout = Duration.ofMinutes(30);
    private Duration absoluteTimeout = Duration.ofHours(8);
    private PermissionMapper permissions = PermissionMapper.scopes();
    private ClientSelector clients = ClientSelector.homeClient();
    private @Nullable ApplicationCode application;
    private String defaultLanding = "/";
    private ReturnToPolicy returnTo = ReturnToPolicy.sameOriginPath();
    private @Nullable String postLogoutPath;
    private LoginFailureHandler loginFailure = LoginFailureHandler.json();
    private String scope = "openid profile email";
    private @Nullable String loginTheme;
    private @Nullable Middleware<Request, Response> rateLimit;
    private boolean rateLimited = true;
    private boolean bearer = true;
    private Duration httpTimeout = Duration.ofSeconds(10);
    private boolean provideResolver = true;
    private @Nullable FieldOptions field;
    private ClaimsMapper claimsMapper = ClaimsMapper.flowCatalyst();
    private @Nullable String accessTokenAudience;
    private @Nullable String requiredTokenUse = "api";

    private Builder(Boot boot) {
      this.boot = boot;
    }

    public Builder sessions(SessionStore store) {
      this.sessionStore = store;
      this.cookieSessions = false;
      return this;
    }

    public Builder cookieSessions() {
      this.cookieSessions = true;
      this.sessionStore = null;
      return this;
    }

    public Builder idleTimeout(Duration value) {
      if (value.isNegative() || value.isZero()) {
        throw new IllegalArgumentException("idleTimeout must be positive");
      }
      this.idleTimeout = value;
      return this;
    }

    public Builder absoluteTimeout(Duration value) {
      if (value.isNegative() || value.isZero()) {
        throw new IllegalArgumentException("absoluteTimeout must be positive");
      }
      this.absoluteTimeout = value;
      return this;
    }

    public Builder permissions(PermissionMapper value) {
      this.permissions = value;
      return this;
    }

    public Builder clients(ClientSelector value) {
      this.clients = value;
      return this;
    }

    public Builder application(ApplicationCode value) {
      this.application = value;
      return this;
    }

    public Builder defaultLanding(String path) {
      if (!ReturnToPolicy.isSameOriginPath(path)) {
        throw new IllegalArgumentException("the default landing must be a same-origin path: " + path);
      }
      this.defaultLanding = path;
      return this;
    }

    public Builder returnTo(ReturnToPolicy value) {
      this.returnTo = value;
      return this;
    }

    public Builder postLogoutRedirect(String path) {
      if (!ReturnToPolicy.isSameOriginPath(path)) {
        throw new IllegalArgumentException("the post-logout redirect must be a same-origin path: " + path);
      }
      this.postLogoutPath = path;
      return this;
    }

    public Builder loginFailure(LoginFailureHandler value) {
      this.loginFailure = value;
      return this;
    }

    public Builder scope(String value) {
      List<String> scopes = Arrays.asList(value.trim().split("\\s+"));
      if (!scopes.contains("openid")) {
        throw new IllegalArgumentException("the scope must contain openid");
      }
      if (scopes.contains("offline_access")) {
        throw new IllegalArgumentException(
            "offline_access is not supported: sessions keep no refresh token");
      }
      this.scope = String.join(" ", scopes);
      return this;
    }

    public Builder loginTheme(String identifier) {
      if (identifier.length() > 64 || !identifier.matches("[a-z0-9]([a-z0-9-]*[a-z0-9])?")) {
        throw new IllegalArgumentException("a login theme is a client identifier: " + identifier);
      }
      this.loginTheme = identifier;
      return this;
    }

    public Builder rateLimit(Middleware<Request, Response> middleware) {
      this.rateLimit = middleware;
      this.rateLimited = true;
      return this;
    }

    public Builder noRateLimit() {
      this.rateLimit = null;
      this.rateLimited = false;
      return this;
    }

    public Builder noBearer() {
      this.bearer = false;
      return this;
    }

    public Builder httpTimeout(Duration value) {
      if (value.isNegative() || value.isZero()) {
        throw new IllegalArgumentException("httpTimeout must be positive");
      }
      this.httpTimeout = value;
      return this;
    }

    public Builder noContextResolver() {
      this.provideResolver = false;
      return this;
    }

    public Builder fieldWorkers(FieldOptions options) {
      this.field = options;
      return this;
    }

    /** Sets a custom {@link ClaimsMapper} for standalone OIDC providers. */
    public Builder claimsMapper(ClaimsMapper mapper) {
      this.claimsMapper = mapper;
      return this;
    }

    /** Sets the expected {@code aud} claim on bearer access tokens (default: {@code auth.issuer}). */
    public Builder accessTokenAudience(String audience) {
      this.accessTokenAudience = audience;
      return this;
    }

    /**
     * Sets the required {@code token_use} claim on bearer access tokens (default: {@code "api"}).
     * Pass {@code null} or {@code ""} to accept standard OIDC access tokens without {@code
     * token_use}.
     */
    public Builder requireTokenUse(@Nullable String value) {
      this.requiredTokenUse = value;
      return this;
    }

    public Service build() {
      Config config = boot.config();
      InstantSource clock = boot.clock();
      URI issuer = config.get(ISSUER);
      URI base = config.get(PUBLIC_BASE_URL);
      String env = config.environment();
      boolean development = env.equals("local") || env.equals("test");
      checkUrl("auth.issuer", issuer, development);
      checkUrl("auth.public-base-url", base, development);
      String basePath = base.getPath();
      if ((basePath != null && !basePath.isEmpty() && !basePath.equals("/"))
          || base.getQuery() != null
          || base.getFragment() != null) {
        throw new IllegalArgumentException(
            "auth.public-base-url must be an origin with no path, query or fragment: " + base);
      }
      boolean secure = base.getScheme().equalsIgnoreCase("https");
      if (!secure) {
        LOG.warn(
            "SESSIONS OVER PLAIN HTTP ({}): development only; cookies are sent without Secure and without the __Host- prefix",
            base);
      }
      if (issuer.getScheme().equalsIgnoreCase("http")) {
        LOG.warn("the platform ({}) is reached over plain http: development only", issuer);
      }
      String clientId = config.get(CLIENT_ID);
      Secret secret = config.find(CLIENT_SECRET).filter(v -> !v.reveal().isBlank()).orElse(null);

      SessionStore store;
      if (cookieSessions) {
        Secret keys =
            config
                .find(COOKIE_KEYS)
                .orElseThrow(
                    () ->
                        new IllegalArgumentException(
                            "the cookie session store needs auth.cookie-keys"));
        store = CookieSessionStore.create(CookieKeys.parse(keys), clock);
      } else if (sessionStore != null) {
        store = sessionStore;
      } else {
        throw new IllegalStateException(
            "auth needs a session store: call .sessions(...) or .cookieSessions()");
      }

      String origin = CsrfGuard.origin(base);
      Platform platform = new Platform(issuer, httpTimeout, clock, development);
      PlatformTokens tokens =
          new PlatformTokens(platform, clock, claimsMapper, accessTokenAudience, requiredTokenUse);
      RelyingParty rp =
          new RelyingParty(
              platform,
              clientId,
              secret,
              origin + "/auth/callback",
              scope,
              loginTheme,
              clock,
              claimsMapper);
      Cookies cookies = new Cookies(secure);
      Authorities authorities = new Authorities(permissions, clients, application);
      SessionManager manager = new SessionManager(store, clock, idleTimeout, absoluteTimeout);
      Sessions sessions =
          new Sessions(manager, cookies, CsrfGuard.forSessions(base), authorities, clock);
      AuthContextResolver.FieldAuth fieldAuth = buildFieldAuth(config, clock, base, tokens);
      AuthContextResolver resolver =
          new AuthContextResolver(sessions, bearer ? tokens : null, authorities, fieldAuth);
      String postLogout = postLogoutPath == null ? null : origin + postLogoutPath;
      AuthRoutes routes =
          new AuthRoutes(
              rp, manager, sessions, cookies, returnTo, defaultLanding, loginFailure, postLogout, clock);
      if (!store.revocable()) {
        LOG.info(
            "session store keeps nothing on the server: logout cannot revoke a copied session cookie");
      }
      return new Service(
          tokens,
          sessions,
          resolver,
          routes,
          fieldAuth,
          loginFailure,
          rateLimit,
          rateLimited,
          provideResolver,
          clock,
          Platform.normalise(issuer),
          config.environment());
    }

    private AuthContextResolver.@Nullable FieldAuth buildFieldAuth(
        Config config, InstantSource clock, URI base, PlatformTokens tokens) {
      FieldOptions options = field;
      if (options == null) {
        return null;
      }
      ApplicationCode appCode = application;
      if (appCode == null) {
        throw new IllegalStateException(
            "field workers need the application code (a token's audience must equal it): Auth.builder(boot).application(new ApplicationCode(...))");
      }
      Secret keys =
          config
              .find(COOKIE_KEYS)
              .orElseThrow(
                  () ->
                      new IllegalArgumentException(
                          "field workers need auth.cookie-keys (the DPoP nonces derive from them)"));
      FieldNonces nonces = new FieldNonces(CookieKeys.parse(keys), clock);
      FieldReplayCache cache = options.replayCacheInstance();
      if (cache == null) {
        cache = FieldReplayCache.memory(clock);
        LOG.warn(
            "field workers use the in-memory proof replay cache: with more than one replica a captured DPoP proof can be replayed"
                + " against another replica for up to 11 minutes; pass FieldOptions.builder().replayCache(RedisFieldReplayCache.create(...))");
      }
      FieldTokens fieldTokens = FieldTokens.create(tokens, appCode, clock);
      String origin = CsrfGuard.origin(base);
      FieldVerifier verifier =
          new FieldVerifier(fieldTokens, origin, options.proofWindow(), nonces, cache, clock);
      return new AuthContextResolver.FieldAuth(
          verifier, nonces, options.permissions(), fieldTokens, origin, appCode);
    }
  }

  private static void checkUrl(String key, URI uri, boolean development) {
    String scheme = uri.getScheme();
    if (scheme == null
        || uri.getHost() == null
        || !(scheme.equalsIgnoreCase("https") || scheme.equalsIgnoreCase("http"))) {
      throw new IllegalArgumentException(key + " must be an absolute http(s) URL: " + uri);
    }
    if (scheme.equalsIgnoreCase("http") && !development) {
      throw new IllegalStateException(
          key
              + " is plain http, which is allowed only when APP_ENV is local or test; session cookies would travel in clear text");
    }
  }

  private static KeyResolver warnOnForwardedFor(KeyResolver peer) {
    AtomicBoolean warned = new AtomicBoolean();
    return request -> {
      if (request.header("X-Forwarded-For") != null && warned.compareAndSet(false, true)) {
        LOG.warn(
            "a request carried X-Forwarded-For, but the sign-in rate limiter keys on the TCP peer: behind a proxy every"
                + " user shares one bucket; pass rateLimit(RateLimit.by(limiter, KeyResolvers.forwardedFor(n)).build())");
      }
      return peer.key(request);
    };
  }

  /**
   * Who the request is authenticated as, once the context resolver ran (on a route declared with
   * {@code RouteOptions.requiresContext()}).
   *
   * @param request the request
   * @return the authenticated principal, or empty before resolution or on other routes (use {@link
   *     Sessions#current} there)
   */
  public static Optional<Authenticated> current(Request request) {
    return Optional.ofNullable(request.attribute(RequestState.AUTHENTICATED));
  }

  /**
   * Route middleware that answers {@code 403 FORBIDDEN} unless the context holds the permission
   * ({@code Context.hasPermission}). Use it on a route that requires a context.
   *
   * <pre>{@code
   * routes.post("/api/v1/ingestions", admin::create,
   *     RouteOptions.requiresContext().with(Auth.require("ingestor:ingestion:manage")));
   * }</pre>
   *
   * @param permission the permission needed
   * @return the middleware
   */
  public static Middleware<Request, Response> require(String permission) {
    if (permission.isBlank()) {
      throw new IllegalArgumentException("a required permission must not be blank");
    }
    return (request, next) ->
        request.context().hasPermission(permission)
            ? next.handle(request)
            : HttpErrors.forbidden("FORBIDDEN", "this needs the permission " + permission);
  }

  /**
   * Route middleware that answers {@code 403 FORBIDDEN} unless the request was authenticated one of
   * the given ways (contract section 15.5). A route that is for field workers only passes {@link
   * Authenticated.Source#FIELD}; one that must never be reached by a field worker passes {@code
   * SESSION} and {@code BEARER}. Use it on a route that requires a context.
   *
   * <pre>{@code
   * routes.post("/api/v1/gates/open", gates::open,
   *     RouteOptions.requiresContext().with(Auth.requireSource(Authenticated.Source.FIELD)));
   * }</pre>
   *
   * @param allowed the accepted sources; at least one
   * @return the middleware
   */
  public static Middleware<Request, Response> requireSource(Authenticated.Source... allowed) {
    if (allowed.length == 0) {
      throw new IllegalArgumentException("at least one source must be allowed");
    }
    java.util.Set<Authenticated.Source> accepted = java.util.EnumSet.copyOf(java.util.List.of(allowed));
    return (request, next) -> {
      Optional<Authenticated> who = current(request);
      return who.isPresent() && accepted.contains(who.get().source())
          ? next.handle(request)
          : HttpErrors.forbidden("FORBIDDEN", "this route does not accept this kind of sign-in");
    };
  }
}
