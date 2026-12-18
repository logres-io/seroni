package auth_test

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/auth/authdb"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// The platform's id_token carries roles, not permissions, and only the application knows what
// its roles mean: a PermissionMapper turns a Principal into the permissions of its Context. It
// runs on every request, so a change of mapping takes effect at once. ScopesMapper (the scope of a
// bearer token) combined with ByRole is the usual pair.
func ExampleByRole() {
	mapping := auth.ScopesMapper().And(auth.ByRole(map[string][]string{
		"shipping:dispatcher": {"shipping:shipment:read", "shipping:shipment:manage"},
		"shipping:viewer":     {"shipping:shipment:read"},
	}))
	perms := mapping(auth.User("prn_1", "shipping:viewer"))
	fmt.Println(perms)
	fmt.Println(auth.NoPermissions()(auth.User("prn_2", "shipping:dispatcher")))
	// Output:
	// [shipping:shipment:read]
	// []
}

type role struct {
	name  string
	perms []string
}

func (r role) RoleName() string          { return r.name }
func (r role) RolePermissions() []string { return r.perms }

// ByRoleDefinitions builds the mapping from the same role list that is synced to the platform,
// prefixing each name with the application code.
func ExampleByRoleDefinitions() {
	mapping := auth.ByRoleDefinitions(fw.MustApplicationCode("shipping"),
		role{"dispatcher", []string{"shipping:shipment:manage"}})
	fmt.Println(mapping(auth.User("prn_1", "shipping:dispatcher")))
	// Output: [shipping:shipment:manage]
}

// User and ClientUser make a Principal for a test or a fixture; the methods answer the questions
// a handler asks about one.
func ExampleClientUser() {
	p := auth.ClientUser("prn_1", "clt_9", "acme", "shipping:dispatcher")
	fmt.Println(p.HasRole("shipping:dispatcher"), p.HasScope("x"), p.MayActFor("acme"))
	id, ok := p.HomeClientIdentifier()
	fmt.Println(id, ok, auth.User("prn_2").Kind)
	// Output:
	// true false true
	// acme true USER
}

// Declare runs at declaration time, beside httpfw.Declare, and declares the auth.* settings. Build
// runs in the application's build function: name the session store, the application, the
// permission mapping and any other behaviour as options. The module provides the resolver and the
// /auth/* routes that httpfw.NewServer takes.
func ExampleDeclared_Build() {
	setup := func(app *fw.App, web *httpfw.Declared, b *fw.Boot, dbs *database.Databases) {
		declared := auth.Declare(app, web)
		build := func(ctx context.Context) (*httpfw.Server, error) {
			sessions, err := declared.Build(ctx, b,
				auth.SessionStore(authdb.Factory(dbs)),
				auth.Application(fw.MustApplicationCode("shipping")),
				auth.Permissions(auth.ScopesMapper().And(auth.ByRole(map[string][]string{
					"shipping:dispatcher": {"shipping:shipment:manage"},
				}))),
				auth.DefaultLanding("/shipments"),
				auth.PostLogoutRedirect("/"))
			if err != nil {
				return nil, err
			}
			return httpfw.NewServer(b, web, []*httpfw.Routes{sessions.Routes()}, httpfw.WithResolver(sessions.Resolver()))
		}
		_ = build
	}
	_ = setup
}

// A route that needs a permission says so with Require; a route that must be reachable only by
// field workers (or never by them) says so with RequireSource. Both need a route that requires a
// context, which HandleContext gives.
func ExampleRequire() {
	rt := httpfw.NewRoutes("shipments")
	rt.HandleContext("POST /api/shipments/{id}/dispatch",
		func(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
			who, _ := auth.Current(r)
			httpfw.Text(w, 200, "dispatched by "+who.Principal.ID)
			return nil
		}, httpfw.With(auth.Require("shipping:shipment:manage")))
	rt.HandleContext("POST /api/gate/open",
		func(w http.ResponseWriter, _ *http.Request, _ fw.Context) error {
			httpfw.NoContent(w)
			return nil
		}, httpfw.With(auth.RequireSource(auth.SourceField)))
}

// Cookie keys seal the session cookie. GenerateCookieKey makes a new key in the list format of
// the auth.cookie-keys setting; ParseCookieKeys checks one. The first key seals, the others only
// open, so a key can be rotated without signing everyone out.
func ExampleGenerateCookieKey() {
	k1, _ := auth.GenerateCookieKey("2026-12")
	keys, err := auth.ParseCookieKeys(k1)
	fmt.Println(keys != nil, err)
	_, err = auth.ParseCookieKeys("not a key")
	fmt.Println(err != nil)
	// Output:
	// true <nil>
	// true
}

// Test support: Module.Testing creates a real session in the application's store and returns the
// Cookie header, so a test exercises the real routes, CSRF rules and permission mapping without
// an identity provider. It is refused unless APP_ENV is "test".
func ExampleTesting() {
	use := func(ctx context.Context, module *auth.Module, req *http.Request) {
		testing, err := module.Testing()
		if err != nil {
			return
		}
		cookie, _ := testing.Cookie(ctx, auth.User("prn_1", "shipping:dispatcher"))
		req.Header.Set("Cookie", cookie)
		req.Header.Set("Sec-Fetch-Site", "same-origin") // for an unsafe method
	}
	_ = use
}

// PlatformTokens verifies platform access tokens without sessions, for a service that only
// receives API calls. Build one per platform and keep it, so the signing keys are cached.
func ExampleNewPlatformTokens() {
	var (
		clock fw.Clock
		ctx   context.Context
	)
	tokens, err := auth.NewPlatformTokens("https://platform.acme.example", 5*time.Second, clock, nil,
		auth.TokensAudience("shipping"))
	if err != nil {
		return
	}
	switch res := tokens.Verify(ctx, "eyJ...").(type) {
	case auth.Valid:
		_ = res
	case auth.Invalid:
	case auth.Unavailable:
	}
}
