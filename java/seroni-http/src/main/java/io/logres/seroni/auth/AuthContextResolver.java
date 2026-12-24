package io.logres.seroni.auth;

import io.logres.seroni.context.ApplicationCode;
import io.logres.seroni.context.ClientId;
import io.logres.seroni.context.Context;
import io.logres.seroni.http.ContextResolver;
import io.logres.seroni.http.HttpException;
import io.logres.seroni.http.Request;
import io.logres.seroni.http.ResourceAudience;
import io.logres.seroni.http.ResourceResolver;
import java.util.Collection;
import java.util.HashSet;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;
import org.jspecify.annotations.Nullable;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The real {@link ContextResolver} (contract section 7.1): a platform bearer token wins and never
 * falls back to the cookie; with field workers enabled, so does the {@code DPoP} scheme (section
 * 15); else the session cookie; else {@code 401 UNAUTHENTICATED}, which
 * {@link Auth}'s middleware turns into a {@code 302} for an HTML navigation. It is also the
 * {@link ResourceResolver} of a route that is a protected resource of its own (the MCP endpoint).
 */
public final class AuthContextResolver implements ResourceResolver {

  private static final Logger LOG = LoggerFactory.getLogger(AuthContextResolver.class);

  private final Sessions sessions;
  private final @Nullable PlatformTokens bearer;
  private final Authorities authorities;
  private final @Nullable FieldAuth field;
  private volatile @Nullable ClientGate gate;
  // set once a token issued for the platform was let through on a resource route by the transition
  // setting, so the WARN line is written once per process
  private final AtomicBoolean issuerWarned = new AtomicBoolean();
  // whom warnUnmappedRoles named, a thousand at most
  private final Set<String> unmapped = new HashSet<>();

  AuthContextResolver(Sessions sessions, @Nullable PlatformTokens bearer, Authorities authorities) {
    this(sessions, bearer, authorities, null);
  }

  AuthContextResolver(Sessions sessions, @Nullable PlatformTokens bearer, Authorities authorities, @Nullable FieldAuth field) {
    this.sessions = sessions;
    this.bearer = bearer;
    this.authorities = authorities;
    this.field = field;
  }

  /** What the DPoP branch needs: the verifier, the nonces to issue and the field permission mapping. */
  record FieldAuth(
      FieldVerifier verifier, FieldNonces nonces, FieldPermissionResolver permissions, FieldTokens tokens, String publicBase, ApplicationCode application) {}

  /**
   * Whether the request presents credentials at all: an {@code Authorization} header (bearer or
   * DPoP) or the session cookie. A route that also serves callers without credentials (a push
   * subscribe with tickets only) resolves the context only when this is true, so a bad credential
   * is still a 401.
   *
   * @param request the request
   * @return true when it carries an {@code Authorization} header or the session cookie
   */
  public boolean carriesCredentials(Request request) {
    if (!request.headers("Authorization").isEmpty()) {
      return true;
    }
    return Cookies.read(request, sessions.cookies().sessionName()) != null;
  }

  /**
   * What {@link #resolve} authenticated the request as: the source, the credential's expiry and,
   * for a field worker, the device key, device and login family.
   *
   * @param request a request that {@link #resolve} has resolved
   * @return the authentication, empty when the request was not resolved (or failed)
   */
  public static Optional<Authenticated> authenticated(Request request) {
    return Optional.ofNullable(request.attribute(RequestState.AUTHENTICATED));
  }

  /**
   * Installs the client lifecycle's gate (tenant-lifecycle contract section 8): it runs after every
   * Context this resolver resolves, except one for the platform client. Call it in a module's
   * {@code boot}, before the server serves; a second call replaces the first, and null removes it.
   *
   * @param value the gate ({@code ClientRegistry::check}), or null for none
   */
  public void gateClients(@Nullable ClientGate value) {
    this.gate = value;
  }

  @Override
  public Context resolve(Request request) throws Exception {
    return contextOf(request, authenticate(request));
  }

  /**
   * Resolves the context of a route marked {@code RouteOptions.forResource} (the MCP endpoint, MCP
   * contract section 4.4): only a platform bearer token opens it, and only one issued for the
   * route's resource ({@code aud} is the resource's canonical URI). A token issued for the platform
   * ({@code aud} the issuer), which every other route requires, is refused there unless {@code
   * audience.issuerAllowedBy()} names the transition setting, which is then reported at WARN once
   * per process. A session cookie, a field credential or any other scheme is {@code 401}.
   */
  @Override
  public Context resolveResource(Request request, ResourceAudience audience) throws Exception {
    PlatformTokens tokens = bearer;
    String authorization = request.header("Authorization");
    if (tokens == null || authorization == null || !authorization.regionMatches(true, 0, "Bearer ", 0, 7)) {
      throw unauthenticated();
    }
    TokenResult result =
        tokens.verifyResource(authorization.substring(7).trim(), audience.resource(), !audience.issuerAllowedBy().isEmpty());
    return switch (result) {
      case TokenResult.Valid v -> {
        if (v.token().resource() == null && issuerWarned.compareAndSet(false, true)) {
          LOG.warn(
              "a token issued for the platform, not for this resource, was accepted because {} is true; the agent must ask the platform"
                  + " for a token with resource={}. The setting is a transition and is removed in the release after next (MCP contract section 4.4)",
              audience.issuerAllowedBy(),
              audience.resource());
        }
        yield contextOf(
            request,
            authorities.authenticate(v.token().principal(), request, Authenticated.Source.BEARER, v.token().expiresAt(), null, null));
      }
      case TokenResult.Invalid i -> {
        LOG.debug("refused a bearer token for the resource {}: {}", audience.resource(), i.reason());
        throw unauthenticated();
      }
      case TokenResult.Unavailable u -> {
        LOG.warn("a bearer token could not be checked: {}", u.reason());
        throw new HttpException(503, "UNAVAILABLE", "tokens cannot be checked right now; try again");
      }
    };
  }

  /** The context of an authenticated request, through the client lifecycle's gate. */
  private Context contextOf(Request request, Authenticated a) throws Exception {
    request.attribute(RequestState.AUTHENTICATED, a);
    warnUnmappedRoles(a);
    Context cx = authorities.context(a, request);
    ClientGate g = gate;
    if (g != null && !cx.client().equals(ClientId.PLATFORM)) {
      g.check(cx, request.openToHeldClients());
    }
    return cx;
  }

  /**
   * Explains the 403s to come, once for each principal: the platform leaves the permissions out of a
   * token that was requested without scopes, and only its roles remain.
   */
  private void warnUnmappedRoles(Authenticated a) {
    Principal p = a.principal();
    if (a.source() != Authenticated.Source.BEARER || !a.permissions().isEmpty() || !p.scopes().isEmpty() || p.roles().isEmpty()) {
      return;
    }
    synchronized (unmapped) {
      if (unmapped.size() >= 1000 || !unmapped.add(p.id().value())) {
        return;
      }
    }
    LOG.atWarn()
        .addKeyValue("token_principal", p.id().value())
        .addKeyValue("token_roles", p.roles())
        .log(
            "a bearer token has roles but gives no permissions here: the caller must ask for its permissions as scopes when it"
                + " requests the token, or the application must map its roles");
  }

  private Authenticated authenticate(Request request) throws Exception {
    PlatformTokens tokens = bearer;
    String authorization = request.header("Authorization");
    FieldAuth fieldAuth = field;
    if (fieldAuth != null && authorization != null && authorization.regionMatches(true, 0, "DPoP ", 0, 5)) {
      return authenticateField(request, authorization.substring(5).trim(), fieldAuth);
    }
    if (tokens != null && authorization != null) {
      if (!authorization.regionMatches(true, 0, "Bearer ", 0, 7)) {
        throw unauthenticated();
      }
      return switch (tokens.verify(authorization.substring(7).trim())) {
        case TokenResult.Valid v ->
            authorities.authenticate(v.token().principal(), request, Authenticated.Source.BEARER, v.token().expiresAt(), null, null);
        case TokenResult.Invalid i -> {
          LOG.debug("refused a bearer token: {}", i.reason());
          throw unauthenticated();
        }
        case TokenResult.Unavailable u -> {
          LOG.warn("a bearer token could not be checked: {}", u.reason());
          throw new HttpException(503, "UNAVAILABLE", "tokens cannot be checked right now; try again");
        }
      };
    }
    Optional<Authenticated> session = sessions.current(request);
    if (session.isPresent()) {
      return session.get();
    }
    throw unauthenticated();
  }

  /**
   * Contract section 15.1: the {@code DPoP} scheme is step 1b. There is no fall-back to the cookie.
   * Every answer carries a fresh {@code DPoP-Nonce}, so a client rarely needs the retry.
   */
  private Authenticated authenticateField(Request request, String token, FieldAuth fieldAuth) throws Exception {
    String nonce = fieldAuth.nonces().issue();
    RequestState.of(request).dpopNonce(nonce);
    FieldVerifier.Outcome outcome = fieldAuth.verifier().verify(token, request.headers("DPoP"), request.method().name(), request.path());
    return switch (outcome) {
      case FieldVerifier.Outcome.Verified v -> {
        if (!authorities.fieldMayActFor(v.worker(), request)) {
          // the same refusal a user of another client gets (contract section 7.3)
          throw new FieldAuthException(403, "CLIENT_NOT_PERMITTED", "the principal may not act for this client", null, nonce);
        }
        yield authorities.field(v.worker(), fieldPermissions(request, v.worker(), fieldAuth, nonce));
      }
      case FieldVerifier.Outcome.Refused r -> {
        LOG.debug("refused a field credential: {}", r.reason());
        throw new FieldAuthException(401, "UNAUTHENTICATED", "authentication is required", "DPoP error=\"invalid_token\"", nonce);
      }
      case FieldVerifier.Outcome.NonceRequired n ->
          throw new FieldAuthException(401, "USE_DPOP_NONCE", "retry with the DPoP-Nonce from this answer", "DPoP error=\"use_dpop_nonce\"", nonce);
      case FieldVerifier.Outcome.PinChangeRequired p ->
          throw new FieldAuthException(403, "PIN_CHANGE_REQUIRED", "the PIN must be changed on the platform before this application can be used", null, nonce);
      case FieldVerifier.Outcome.Unavailable u -> {
        LOG.warn("a field credential could not be checked: {}", u.reason());
        throw new FieldAuthException(503, "UNAVAILABLE", "tokens cannot be checked right now; try again", null, nonce);
      }
    };
  }

  /** The worker's permissions; a resolver that fails answers 503, never "no permissions". */
  private static Collection<String> fieldPermissions(Request request, FieldPrincipal worker, FieldAuth fieldAuth, String nonce) {
    try {
      Collection<String> granted = fieldAuth.permissions().permissions(request, worker);
      return granted == null ? Set.of() : granted;
    } catch (Exception e) {
      if (e instanceof InterruptedException) {
        Thread.currentThread().interrupt();
      }
      LOG.warn("a field worker's permissions could not be found: {}", worker.workerId(), e);
      throw new FieldAuthException(503, "UNAVAILABLE", "tokens cannot be checked right now; try again", null, nonce);
    }
  }

  private static HttpException unauthenticated() {
    return new HttpException(401, "UNAUTHENTICATED", "authentication is required");
  }
}
