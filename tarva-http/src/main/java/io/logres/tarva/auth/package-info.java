/**
 * Sessions and login (M4c): the application is its own backend-for-frontend and an OIDC relying
 * party of the FlowCatalyst platform. {@link io.logres.tarva.auth.Auth} adds
 * {@code /auth/login}, {@code /auth/callback}, {@code /auth/session} and {@code /auth/logout}, and
 * provides the {@link io.logres.tarva.http.ContextResolver} that builds the {@code
 * Context} from the session cookie or a platform bearer token. {@link
 * io.logres.tarva.auth.PlatformTokens} verifies platform access tokens on its own.
 * Specification: {@code docs/contracts/sessions-and-login.md}.
 */
@NullMarked
package io.logres.tarva.auth;

import org.jspecify.annotations.NullMarked;
