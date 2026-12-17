package io.logres.seroni.auth;

import io.logres.seroni.core.Declarer;
import io.logres.seroni.http.NoBody;
import io.logres.seroni.http.Operation;
import io.logres.seroni.http.openapi.OpenApi;
import io.logres.seroni.http.openapi.Schema;
import io.logres.seroni.http.openapi.SecurityScheme;

/**
 * The module's two typed operations and what the OpenAPI document needs about them (sessions
 * contract section 4.5, OpenAPI contract sections 7 and 8). Both are public: they answer without a
 * session. {@code /auth/login} and {@code /auth/callback} are browser navigations, not operations.
 */
final class AuthApi {

  /** The production name of the session cookie, documented whatever the environment. */
  static final String SESSION_COOKIE = "__Host-fw_session";

  static final Operation<NoBody, AuthSession> SESSION =
      Operation.get("/auth/session", AuthSession.class)
          .id("getAuthSession")
          .summary("Read the browser session")
          .tag("auth")
          .build();

  static final Operation<NoBody, AuthLogout> LOGOUT =
      Operation.post("/auth/logout", AuthLogout.class)
          .id("logout")
          .summary("Sign out of the application")
          .tag("auth")
          .error(403, "CROSS_ORIGIN_REQUEST", "the request did not come from this application's pages")
          .error(415, "UNSUPPORTED_MEDIA_TYPE", "a request body must be JSON")
          .build();

  private AuthApi() {}

  /** Declares the operations, their fixed components and security schemes via a linear {@link Declarer}. */
  static void declare(Declarer d, boolean bearer, boolean field) {
    OpenApi.declare(d, SESSION, LOGOUT);
    OpenApi.schema(d, AuthSession.class, Schema.oneOf(AuthSession.Authenticated.class, AuthSession.Anonymous.class));
    OpenApi.property(d, AuthSession.Authenticated.class, "authenticated", Schema.bool().constant(true));
    OpenApi.property(d, AuthSession.Anonymous.class, "authenticated", Schema.bool().constant(false));
    OpenApi.property(d, AuthCsrf.class, "mode", Schema.string().constant("fetch-metadata"));
    OpenApi.property(d, AuthCsrf.class, "jsonBodies", Schema.bool().constant(true));
    OpenApi.property(d, AuthLogout.class, "loggedOut", Schema.bool().constant(true));
    OpenApi.property(d, AuthPrincipal.class, "kind", Schema.string().enumOf("USER", "SERVICE"));
    OpenApi.securityScheme(d, "session", SecurityScheme.cookie(SESSION_COOKIE));
    if (bearer) {
      OpenApi.securityScheme(d, "bearer", SecurityScheme.bearer("JWT"));
    }
    if (field) {
      OpenApi.securityScheme(d, "dpop", SecurityScheme.dpop());
    }
  }
}
