package logres_test

import (
	"maps"
	"slices"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/mcp"
)

// The MCP endpoint as a protected resource (MCP contract section 4.4; the platform's MCP
// authorization specification, section 2.1): declared by the sync, last, while the endpoint is on.

func mcpRig(t *testing.T, o rigOptions) *rig {
	t.Helper()
	var md *mcp.Declared
	o.declare = func(app *fw.App) { md = mcp.Declare(app, httpfw.Declare(app)) }
	o.buildOpts = func(*fw.Boot) []logres.BuildOption {
		return []logres.BuildOption{logres.WithMCP(md)}
	}
	env := map[string]string{"MCP_ENABLED": "true", "MCP_PUBLIC_URL": "HTTPS://Orders.Example.com:443/mcp"}
	maps.Copy(env, o.env)
	o.env = env
	o.define = ordersDefinitions
	return startRig(t, o)
}

func TestTheMCPEndpointIsSyncedAsTheApplicationsResource(t *testing.T) {
	r := mcpRig(t, rigOptions{})
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	if err != nil {
		t.Fatal(err)
	}
	if got := r.platform.syncedResources(); !slices.Equal(got, append(slices.Clone(allResources), "resources")) {
		t.Fatalf("synced %v, want the definitions, then the resources", got)
	}
	req, _ := r.platform.syncOf("resources")
	if req.method != "POST" || req.path != "/api/applications/orders/resources/sync" || req.query != "" ||
		req.body != `{"resources":[{"uri":"https://orders.example.com/mcp","name":"orders tools"}]}` {
		t.Errorf("the request: %s %s?%s %s", req.method, req.path, req.query, req.body)
	}
	last := report.Categories[len(report.Categories)-1]
	if last.Category != logres.CategoryResources || last.Outcome != logres.OutcomeSynced || last.Sent != 1 ||
		!slices.Equal(last.Codes, []string{"https://orders.example.com/mcp"}) || last.Category.String() != "RESOURCES" {
		t.Errorf("the category: %+v", last)
	}
}

func TestADryRunReportsTheResourceAndSendsNothing(t *testing.T) {
	r := mcpRig(t, rigOptions{})
	report, err := r.fc.Sync(t.Context(), logres.SyncDryRun)
	if err != nil {
		t.Fatal(err)
	}
	res, ok := report.Of(logres.CategoryResources)
	if !ok || res.Outcome != logres.OutcomeWouldSync || !slices.Equal(res.Codes, []string{"https://orders.example.com/mcp"}) {
		t.Errorf("the category: %+v", res)
	}
	if len(r.platform.syncs()) != 0 {
		t.Error("a dry run sent a request")
	}
}

// With the endpoint disabled nothing is sent: the platform takes the payload as the set, and a
// process that does not serve the endpoint must not withdraw it.
func TestADisabledEndpointIsNotSynced(t *testing.T) {
	r := mcpRig(t, rigOptions{env: map[string]string{"MCP_ENABLED": "false"}})
	report, err := r.fc.Sync(t.Context(), logres.SyncApply)
	if err != nil {
		t.Fatal(err)
	}
	if res, ok := report.Of(logres.CategoryResources); !ok || res.Outcome != logres.OutcomeSkipped {
		t.Errorf("the category: %+v", res)
	}
	if _, sent := r.platform.syncOf("resources"); sent {
		t.Error("a disabled endpoint was synced")
	}
}

func TestTheResourceRefusalsSayWhatToDo(t *testing.T) {
	for code, want := range map[string]string{
		"RESOURCE_TAKEN":    "RESOURCE_TAKEN, another application holds it (the platform says: held by billing). Set mcp.public-url to this application's own address",
		"RESOURCE_RESERVED": "RESOURCE_RESERVED, it is on the platform's own origin (the platform says: held by billing). Serve the endpoint at this application's own address",
	} {
		r := mcpRig(t, rigOptions{})
		status := 400
		if code == "RESOURCE_TAKEN" {
			status = 409
		}
		r.platform.respond("resources", status, `{"error":"`+code+`","message":"held by billing"}`)
		report, err := r.fc.Sync(t.Context(), logres.SyncApply)
		if err == nil {
			t.Fatalf("%s: the sync did not fail", code)
		}
		res, _ := report.Of(logres.CategoryResources)
		if res.Outcome != logres.OutcomeFailed || !strings.Contains(res.Message, "the platform refused the MCP endpoint https://orders.example.com/mcp as a resource: "+want) {
			t.Errorf("%s: %+v", code, res)
		}
		if !strings.Contains(err.Error(), "RESOURCES (") {
			t.Errorf("%s: the error names the category: %v", code, err)
		}
		if other, _ := report.Of(logres.CategoryRoles); other.Outcome != logres.OutcomeSynced {
			t.Errorf("%s: the other categories are synced all the same: %+v", code, other)
		}
	}
}
