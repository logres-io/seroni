package auth_test

import (
	"context"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// The client lifecycle's gate (tenant-lifecycle contract section 8) sits right after the Context is
// resolved: the module fills the seam with GateClients. It sees the route's mark, and a Context for
// the platform client never reaches it.
func TestTheClientGateRunsAfterTheContextIsResolved(t *testing.T) {
	a := mustStart(t, config{})
	type call struct {
		client     string
		openToHeld bool
	}
	var calls []call
	a.module.GateClients(func(_ context.Context, cx fw.Context, openToHeld bool) error {
		calls = append(calls, call{cx.Client().String(), openToHeld})
		if openToHeld {
			return nil
		}
		return httpfw.Forbidden("CLIENT_SUSPENDED", "This client is not available.")
	})
	anon := a.browser()
	client := "Bearer " + a.provider.AccessToken(map[string]any{"tier": "CLIENT", "clients": []any{"clt_1:acme"}})
	if r := anon.get("/api/me", "Authorization", client); r.status != 403 || r.str("error") != "CLIENT_SUSPENDED" {
		t.Fatalf("a held client: %d %s", r.status, r.body)
	}
	if r := anon.get("/api/held", "Authorization", client); r.status != 200 || r.str("client") != "acme" {
		t.Fatalf("a route open to held clients: %d %s", r.status, r.body)
	}
	operator := "Bearer " + a.provider.AccessToken(map[string]any{"tier": "ANCHOR"})
	if r := anon.get("/api/me", "Authorization", operator); r.status != 200 || r.str("client") != "_platform" {
		t.Fatalf("the platform client: %d %s", r.status, r.body)
	}
	if len(calls) != 2 || calls[0] != (call{"acme", false}) || calls[1] != (call{"acme", true}) {
		t.Fatalf("the gate saw %+v", calls)
	}
	a.module.GateClients(nil)
	if r := anon.get("/api/me", "Authorization", client); r.status != 200 {
		t.Fatalf("without a gate: %d %s", r.status, r.body)
	}
}
