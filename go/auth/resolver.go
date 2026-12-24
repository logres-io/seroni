package auth

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// ContextResolver is the real httpfw.ContextResolver (contract section 7.1): a platform bearer
// token wins and never falls back to the cookie; else the session cookie; else 401
// UNAUTHENTICATED, which the module's middleware turns into a 302 for an HTML navigation.
type ContextResolver struct {
	sessions    *Sessions
	bearer      *PlatformTokens // nil when bearer tokens are not accepted
	authorities *authorities
	field       *fieldRuntime // nil when field workers are not enabled
	log         *slog.Logger
	gate        atomic.Pointer[ClientGate]
	// issuerWarned is set once a token whose audience is the issuer was let through on a resource
	// route by the transition setting, so the WARN line is written once per process
	issuerWarned atomic.Bool
	unmapped     warnedPrincipals
}

// warnedPrincipals remembers whom [ContextResolver.warnUnmappedRoles] named, a thousand at most.
type warnedPrincipals struct {
	mu   sync.Mutex
	seen map[string]struct{}
}

func (w *warnedPrincipals) first(id string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, seen := w.seen[id]; seen || len(w.seen) >= 1000 {
		return false
	}
	if w.seen == nil {
		w.seen = map[string]struct{}{}
	}
	w.seen[id] = struct{}{}
	return true
}

// warnUnmappedRoles explains the 403s to come, once for each principal: the platform leaves the
// permissions out of a token that was requested without scopes, and only its roles remain.
func (c *ContextResolver) warnUnmappedRoles(ctx context.Context, a Authenticated) {
	if a.Source != SourceBearer || len(a.Permissions) > 0 || len(a.Principal.Scopes) > 0 || len(a.Principal.Roles) == 0 {
		return
	}
	if c.unmapped.first(a.Principal.ID) {
		c.log.WarnContext(ctx, "a bearer token has roles but gives no permissions here: the caller must ask for its permissions as scopes when it requests the token, or the application must map its roles",
			"token_principal", a.Principal.ID, "token_roles", a.Principal.Roles)
	}
}

// ClientGate decides, right after a request's Context is resolved, whether the application serves
// the Context's client (the client lifecycle's gate, contract tenant-lifecycle section 8): nil lets
// the request through, an error (a 403 or a 503 with its envelope) refuses it before any handler.
// openToHeld says the route was registered with httpfw.OpenToHeldClients. It is not called for the
// platform client.
type ClientGate func(ctx context.Context, cx fw.Context, openToHeld bool) error

// GateClients installs the client lifecycle's gate on the resolver: clientlifecycle's
// Registry.Check. Call it in the build function, before the server serves; a second call replaces
// the first. The auth module does not import the lifecycle module: this is the seam it fills.
func (m *Module) GateClients(g ClientGate) {
	if g == nil {
		m.resolver.gate.Store(nil)
		return
	}
	m.resolver.gate.Store(&g)
}

var _ httpfw.ResourceResolver = (*ContextResolver)(nil)

func unauthenticated() error { return httpfw.Unauthenticated("authentication is required") }

// Resolve implements httpfw.ContextResolver.
func (c *ContextResolver) Resolve(r *http.Request) (fw.Context, error) {
	a, err := c.authenticate(r)
	if err != nil {
		return fw.Context{}, err
	}
	return c.contextOf(r, a)
}

// ResolveResource implements httpfw.ResourceResolver, for a route marked httpfw.ForResource (the
// MCP endpoint, MCP contract section 4.4): only a platform bearer token opens it, and only one
// issued for the route's resource (aud is the resource's canonical URI). A token issued for the
// platform (aud the issuer), which every other route requires, is refused there unless
// a.IssuerAllowedBy names the transition setting, which is then reported at WARN once per process.
// A session cookie, a field credential or any other scheme is 401.
func (c *ContextResolver) ResolveResource(r *http.Request, a httpfw.ResourceAudience) (fw.Context, error) {
	authorization := r.Header.Get("Authorization")
	if c.bearer == nil || len(authorization) < 7 || !strings.EqualFold(authorization[:7], "Bearer ") {
		return fw.Context{}, unauthenticated()
	}
	switch res := c.bearer.VerifyResource(r.Context(), strings.TrimSpace(authorization[7:]), a.Resource, a.IssuerAllowedBy != "").(type) {
	case Valid:
		if res.Token.Resource == "" && c.issuerWarned.CompareAndSwap(false, true) {
			c.log.WarnContext(r.Context(), "a token issued for the platform, not for this resource, was accepted because "+a.IssuerAllowedBy+
				" is true; the agent must ask the platform for a token with resource="+a.Resource+
				". The setting is a transition and is removed in the release after next (MCP contract section 4.4)",
				"resource", a.Resource)
		}
		authenticated, err := c.authorities.authenticate(res.Token.Principal, r, SourceBearer, res.Token.ExpiresAt, time.Time{}, time.Time{})
		if err != nil {
			return fw.Context{}, err
		}
		return c.contextOf(r, authenticated)
	case Invalid:
		c.log.DebugContext(r.Context(), "refused a bearer token for a resource", "reason", res.Reason, "resource", a.Resource)
		return fw.Context{}, unauthenticated()
	case Unavailable:
		c.log.WarnContext(r.Context(), "a bearer token could not be checked", "reason", res.Reason)
		return fw.Context{}, httpfw.NewError(http.StatusServiceUnavailable, "UNAVAILABLE", "tokens cannot be checked right now; try again")
	}
	return fw.Context{}, unauthenticated()
}

// contextOf is the Context of an authenticated request, through the client lifecycle's gate.
func (c *ContextResolver) contextOf(r *http.Request, a Authenticated) (fw.Context, error) {
	stateOf(r).setAuthenticated(&a)
	c.warnUnmappedRoles(r.Context(), a)
	cx, err := c.authorities.context(a, r)
	if err != nil {
		return fw.Context{}, err
	}
	if g := c.gate.Load(); g != nil && cx.Client() != PlatformClient {
		if err := (*g)(r.Context(), cx, httpfw.RouteOpenToHeldClients(r)); err != nil {
			return fw.Context{}, err
		}
	}
	return cx, nil
}

func (c *ContextResolver) authenticate(r *http.Request) (Authenticated, error) {
	authorization := r.Header.Get("Authorization")
	if c.field != nil && isDPoP(r) {
		return c.authenticateField(r, strings.TrimSpace(authorization[len("DPoP "):]))
	}
	if c.bearer != nil && authorization != "" {
		if len(authorization) < 7 || !strings.EqualFold(authorization[:7], "Bearer ") {
			return Authenticated{}, unauthenticated()
		}
		switch res := c.bearer.Verify(r.Context(), strings.TrimSpace(authorization[7:])).(type) {
		case Valid:
			return c.authorities.authenticate(res.Token.Principal, r, SourceBearer, res.Token.ExpiresAt, time.Time{}, time.Time{})
		case Invalid:
			c.log.DebugContext(r.Context(), "refused a bearer token", "reason", res.Reason)
			return Authenticated{}, unauthenticated()
		case Unavailable:
			c.log.WarnContext(r.Context(), "a bearer token could not be checked", "reason", res.Reason)
			return Authenticated{}, httpfw.NewError(http.StatusServiceUnavailable, "UNAVAILABLE", "tokens cannot be checked right now; try again")
		}
	}
	session, err := c.sessions.Current(r)
	if err != nil {
		return Authenticated{}, err
	}
	if session == nil {
		return Authenticated{}, unauthenticated()
	}
	return *session, nil
}

// CarriesCredentials reports whether the request presents credentials at all: an Authorization
// header (bearer or DPoP) or the session cookie. A route that also serves callers without
// credentials (push subscribe with tickets only) resolves the context only when it does, so a bad
// credential is still a 401.
func (m *Module) CarriesCredentials(r *http.Request) bool {
	if len(r.Header.Values("Authorization")) > 0 {
		return true
	}
	return readCookie(r, m.sessions.cookies.sessionName()) != ""
}

// isDPoP reports whether the request uses the DPoP authorization scheme (any case).
func isDPoP(r *http.Request) bool {
	a := r.Header.Get("Authorization")
	return len(a) > len("DPoP ") && strings.EqualFold(a[:len("DPoP ")], "DPoP ")
}

// authenticateField is step 1b of contract section 7.1 (amended by section 15): a field access token
// with its DPoP proof. The answers: 401 with WWW-Authenticate DPoP error="invalid_token", 401
// USE_DPOP_NONCE with error="use_dpop_nonce", 403 PIN_CHANGE_REQUIRED for a PIN-change-only token,
// and 503 when the keys or the replay cache cannot be read.
func (c *ContextResolver) authenticateField(r *http.Request, token string) (Authenticated, error) {
	st := stateOf(r)
	invalid := func() (Authenticated, error) {
		st.setHeader("WWW-Authenticate", `DPoP error="invalid_token"`)
		return Authenticated{}, unauthenticated()
	}
	proofs := r.Header.Values("DPoP")
	if len(proofs) > 1 {
		c.log.DebugContext(r.Context(), "refused a field credential", "reason", "invalid_proof")
		return invalid()
	}
	proof := ""
	if len(proofs) == 1 {
		proof = proofs[0]
	}
	switch res := c.field.tokens.Verify(r.Context(), token, proof, r.Method, r.URL.EscapedPath()).(type) {
	case FieldValid:
		return c.authorities.fieldAuthenticated(r, res.Principal, c.field.permissions, c.log)
	case FieldInvalid:
		c.log.DebugContext(r.Context(), "refused a field credential", "reason", res.Reason)
		if res.Reason == "pcr" {
			return Authenticated{}, httpfw.Forbidden("PIN_CHANGE_REQUIRED", "the worker must change the PIN before using this application")
		}
		return invalid()
	case FieldNonceRequired:
		st.setHeader("WWW-Authenticate", `DPoP error="use_dpop_nonce"`)
		return Authenticated{}, httpfw.NewError(http.StatusUnauthorized, "USE_DPOP_NONCE", "the proof needs a current DPoP-Nonce; retry with the one in the response")
	case FieldUnavailable:
		c.log.WarnContext(r.Context(), "a field credential could not be checked", "reason", res.Reason)
		return Authenticated{}, httpfw.NewError(http.StatusServiceUnavailable, "UNAVAILABLE", "tokens cannot be checked right now; try again")
	}
	return invalid()
}

// Require is route middleware that answers 403 FORBIDDEN unless the Context holds the permission
// (fw.Context.HasPermission). Use it on a route that requires a context:
//
//	rt.HandleContext("POST /api/v1/ingestions", create, httpfw.With(auth.Require("ingestor:ingestion:manage")))
func Require(permission string) httpfw.Middleware {
	p, err := fw.ParsePermission(permission)
	if err != nil {
		panic("auth.Require: " + err.Error())
	}
	return func(next httpfw.HandlerFunc) httpfw.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) error {
			if !httpfw.ContextOf(r).HasPermission(p) {
				return httpfw.Forbidden("FORBIDDEN", "this needs the permission "+permission)
			}
			return next(w, r)
		}
	}
}
