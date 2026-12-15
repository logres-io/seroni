package httpfw_test

import (
	"net/http"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// plainResolver resolves every request the same way and knows nothing of resources.
type plainResolver struct{}

func (plainResolver) Resolve(*http.Request) (fw.Context, error) {
	return fw.NewContext(fw.MustClientID("acme"), fw.NewCorrelationID())
}

// resourceResolver records the audience a route asked for.
type resourceResolver struct {
	plainResolver
	asked []httpfw.ResourceAudience
}

func (rr *resourceResolver) ResolveResource(r *http.Request, a httpfw.ResourceAudience) (fw.Context, error) {
	rr.asked = append(rr.asked, a)
	return rr.Resolve(r)
}

// A route marked ForResource needs a resolver that can check a token's audience: a resolver that
// cannot is a start-up problem, never a route that accepts any token (MCP contract section 4.4).
func TestARouteForAResourceNeedsAResourceResolver(t *testing.T) {
	t.Parallel()
	rt := httpfw.NewRoutes("agents")
	rt.HandleContext("POST /mcp", func(http.ResponseWriter, *http.Request, fw.Context) error { return nil },
		httpfw.ForResource(httpfw.ResourceAudience{Resource: "https://things.example.com/mcp"}))
	_, err := httpfw.Compile([]*httpfw.Routes{rt}, httpfw.WithResolver(plainResolver{}))
	if err == nil || !strings.Contains(err.Error(), "route POST /mcp accepts only tokens issued for its resource (ForResource), but the ContextResolver is not an httpfw.ResourceResolver") {
		t.Fatalf("got %v", err)
	}
}

// The route's audience reaches the resolver; every other route is resolved as before.
func TestARouteForAResourceIsResolvedByItsAudience(t *testing.T) {
	t.Parallel()
	rt := httpfw.NewRoutes("agents")
	ok := func(w http.ResponseWriter, _ *http.Request, _ fw.Context) error {
		w.WriteHeader(http.StatusNoContent)
		return nil
	}
	want := httpfw.ResourceAudience{Resource: "https://things.example.com/mcp", IssuerAllowedBy: "mcp.accept-issuer-audience"}
	rt.Handle("POST /mcp", func(w http.ResponseWriter, r *http.Request) error { return ok(w, r, httpfw.ContextOf(r)) }, httpfw.ForResource(want))
	rt.HandleContext("GET /api/things", ok)
	rr := &resourceResolver{}
	d := compile(t, []httpfw.Option{httpfw.WithResolver(rr)}, rt)
	if res := do(d, "POST", "/mcp", ""); res.status != http.StatusNoContent {
		t.Fatalf("the resource route: %d %s", res.status, res.body)
	}
	if res := do(d, "GET", "/api/things", ""); res.status != http.StatusNoContent {
		t.Fatalf("an ordinary route: %d %s", res.status, res.body)
	}
	if len(rr.asked) != 1 || rr.asked[0] != want {
		t.Fatalf("the resolver was asked for %v, want once %v", rr.asked, want)
	}
}
