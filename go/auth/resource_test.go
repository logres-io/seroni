package auth_test

import (
	"bytes"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// the resource the test's route serves, as the MCP endpoint does (MCP contract section 4.4)
const resource = "https://app.example/mcp"

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// resourceApp serves POST /mcp as a route of the resource (allowedBy: the transition setting, ""
// when off) beside the ordinary test routes.
func resourceApp(t *testing.T, allowedBy string) (*app, *lockedBuffer) {
	t.Helper()
	logs := &lockedBuffer{}
	a := mustStart(t, config{
		logger: slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelInfo})),
		extra: func() *httpfw.Routes {
			rt := httpfw.NewRoutes("agents")
			rt.HandleContext("POST /mcp", func(w http.ResponseWriter, _ *http.Request, cx fw.Context) error {
				p, _ := cx.Principal()
				return httpfw.JSON(w, 200, map[string]any{"principal": p.String()})
			}, httpfw.ForResource(httpfw.ResourceAudience{Resource: resource, IssuerAllowedBy: allowedBy}))
			return rt
		},
	})
	return a, logs
}

func (a *app) bearer(method, path, token string) response {
	a.t.Helper()
	return a.do(method, path, "", "Authorization", "Bearer "+token)
}

// A token issued for the resource opens the resource's route and nothing else; a token issued for
// the platform opens everything else and not the resource's route.
func TestAResourceRouteAcceptsOnlyTokensIssuedForTheResource(t *testing.T) {
	a, _ := resourceApp(t, "")
	forResource := a.provider.AccessToken(map[string]any{"sub": "prn_AGENT", "aud": resource})
	if r := a.bearer("POST", "/mcp", forResource); r.status != 200 || r.str("principal") != "prn_AGENT" {
		t.Fatalf("a token for the resource at its route: %d %s", r.status, r.body)
	}
	if r := a.bearer("GET", "/api/me", forResource); r.status != 401 {
		t.Errorf("a token for the resource at an ordinary route: %d %s", r.status, r.body)
	}
	forPlatform := a.provider.AccessToken(map[string]any{"sub": "prn_AGENT"})
	if r := a.bearer("POST", "/mcp", forPlatform); r.status != 401 {
		t.Errorf("a token for the platform at the resource's route: %d %s", r.status, r.body)
	}
	if r := a.bearer("GET", "/api/me", forPlatform); r.status != 200 {
		t.Errorf("a token for the platform at an ordinary route: %d %s", r.status, r.body)
	}
	array := a.provider.AccessToken(map[string]any{"sub": "prn_AGENT", "aud": []any{"https://other.example/mcp", resource}})
	if r := a.bearer("POST", "/mcp", array); r.status != 200 {
		t.Errorf("an array aud containing the resource: %d %s", r.status, r.body)
	}
	for name, aud := range map[string]any{
		"another resource":                  "https://other.example/mcp",
		"another resource in an array":      []any{"https://other.example/mcp"},
		"the resource spelled otherwise":    "https://APP.example:443/mcp",
		"the resource with a trailing path": resource + "/",
		"no audience":                       nil,
	} {
		token := a.provider.AccessToken(map[string]any{"sub": "prn_AGENT", "aud": aud})
		if r := a.bearer("POST", "/mcp", token); r.status != 401 {
			t.Errorf("%s: %d %s", name, r.status, r.body)
		}
	}
	// everything else of the token check still applies
	for name, changes := range map[string]map[string]any{
		"another issuer":    {"iss": "https://evil.example"},
		"an identity token": {"token_use": "identity"},
		"expired":           {"exp": begin.Unix() - 61},
		"no subject":        {"sub": nil},
	} {
		changes["aud"] = resource
		if r := a.bearer("POST", "/mcp", a.provider.AccessToken(changes)); r.status != 401 {
			t.Errorf("%s: %d %s", name, r.status, r.body)
		}
	}
	// a session never opens it
	if r := a.do("POST", "/mcp", "", "Cookie", "fw_session=x", "Sec-Fetch-Site", "same-origin"); r.status != 401 {
		t.Errorf("no bearer: %d %s", r.status, r.body)
	}
}

// The transition: with the setting on, a token issued for the platform is accepted at the resource's
// route as well, and the first such token is reported at WARN, once, without token data.
func TestTheTransitionAcceptsTheIssuerAudienceAndSaysSoOnce(t *testing.T) {
	a, logs := resourceApp(t, "mcp.accept-issuer-audience")
	forPlatform := a.provider.AccessToken(map[string]any{"sub": "prn_AGENT"})
	for range 2 {
		if r := a.bearer("POST", "/mcp", forPlatform); r.status != 200 {
			t.Fatalf("a token for the platform during the transition: %d %s", r.status, r.body)
		}
	}
	if r := a.bearer("POST", "/mcp", a.provider.AccessToken(map[string]any{"aud": resource})); r.status != 200 {
		t.Fatalf("a token for the resource during the transition: %d %s", r.status, r.body)
	}
	if r := a.bearer("POST", "/mcp", a.provider.AccessToken(map[string]any{"aud": "https://other.example/mcp"})); r.status != 401 {
		t.Errorf("a token for another resource during the transition: %d %s", r.status, r.body)
	}
	text := logs.String()
	if n := strings.Count(text, "was accepted because mcp.accept-issuer-audience is true"); n != 1 {
		t.Fatalf("the transition was reported %d times, want once:\n%s", n, text)
	}
	if !strings.Contains(text, `"level":"WARN"`) || strings.Contains(text, forPlatform) || strings.Contains(text, "prn_AGENT") {
		t.Errorf("the warning is at WARN and carries no token data:\n%s", text)
	}
}

// A token requested without scopes carries roles alone. When they are mapped to nothing the log says
// why the caller is refused, once for each principal.
func TestRolesThatGiveNoPermissionsAreExplainedOnce(t *testing.T) {
	a, logs := resourceApp(t, "")
	token := func(sub, scope string, roles ...string) string {
		return a.provider.AccessToken(map[string]any{"sub": sub, "scope": scope, "roles": roles})
	}
	for _, tok := range []string{
		token("prn_ROLES", "", "other:clerk"), token("prn_ROLES", "", "other:clerk"), token("prn_SECOND", "", "other:clerk"),
		token("prn_SCOPED", "orders:order:read", "other:clerk"), token("prn_NEITHER", ""),
	} {
		if r := a.bearer("GET", "/api/me", tok); r.status != 200 {
			t.Fatalf("%d %s", r.status, r.body)
		}
	}
	text := logs.String()
	if n := strings.Count(text, "gives no permissions here"); n != 2 {
		t.Errorf("%d warnings, want one for each of the two:\n%s", n, text)
	}
	for _, want := range []string{`"token_principal":"prn_ROLES"`, `"token_principal":"prn_SECOND"`, `"token_roles":["other:clerk"]`} {
		if !strings.Contains(text, want) {
			t.Errorf("no %s in:\n%s", want, text)
		}
	}
}
