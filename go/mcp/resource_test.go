package mcp_test

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/mcp"
)

// TestTheResourceVectors runs conformance/mcp/resource-uris.json: the canonical form of a resource
// URI, which the platform's must agree with (contract section 4.4).
func TestTheResourceVectors(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile("../../conformance/mcp/resource-uris.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []struct {
			Name   string `json:"name"`
			URI    string `json:"uri"`
			Expect struct {
				Canonical string `json:"canonical"`
				Refused   bool   `json:"refused"`
			} `json:"expect"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Cases) < 50 {
		t.Fatalf("only %d cases", len(file.Cases))
	}
	for _, c := range file.Cases {
		got, err := mcp.CanonicalResource(c.URI)
		switch {
		case c.Expect.Refused && err == nil:
			t.Errorf("%s: %q was accepted as %q", c.Name, c.URI, got)
		case !c.Expect.Refused && (err != nil || got != c.Expect.Canonical):
			t.Errorf("%s: %q gave %q, %v; want %q", c.Name, c.URI, got, err, c.Expect.Canonical)
		}
	}
}

// The endpoint accepts only a token issued for its resource: it asks the resolver for the
// canonical mcp.public-url as the audience, and a token issued for the platform only with the
// transition setting (contract section 4.4).
func TestTheEndpointAsksForATokenIssuedForItsResource(t *testing.T) {
	t.Parallel()
	const public = "HTTPS://Audience.Example.com:443/mcp"
	const resource = "https://audience.example.com/mcp"
	r := mustStart(t, rigOptions{env: map[string]string{"MCP_PUBLIC_URL": public}})
	if a := r.old("reader", "tools/list", ""); a.status != 200 {
		t.Fatalf("a token for the resource: %d %s", a.status, a.body)
	}
	if got, ok := audiences.of(resource); !ok || got != (httpfw.ResourceAudience{Resource: resource}) {
		t.Errorf("the endpoint asked for %+v, %v; want the canonical public URL and no transition", got, ok)
	}
	a := r.old("platform", "tools/list", "")
	if a.status != 401 || a.header.Get("WWW-Authenticate") != `Bearer resource_metadata="https://audience.example.com/.well-known/oauth-protected-resource/mcp"` {
		t.Errorf("a token for the platform: %d %q %s", a.status, a.header.Get("WWW-Authenticate"), a.body)
	}
	md := r.send("GET", "/.well-known/oauth-protected-resource/mcp", "", "")
	if md.status != 200 || !strings.HasPrefix(md.body, `{"resource":"`+resource+`","authorization_servers":["https://platform.example.com"],`) {
		t.Errorf("the metadata names the canonical resource and the platform only: %d %s", md.status, md.body)
	}
}

func TestTheTransitionSettingAcceptsATokenIssuedForThePlatform(t *testing.T) {
	t.Parallel()
	const resource = "https://transition.example.com/mcp"
	r := mustStart(t, rigOptions{env: map[string]string{"MCP_PUBLIC_URL": resource, "MCP_ACCEPT_ISSUER_AUDIENCE": "true"}})
	if a := r.old("platform", "tools/list", ""); a.status != 200 {
		t.Fatalf("a token for the platform during the transition: %d %s", a.status, a.body)
	}
	want := httpfw.ResourceAudience{Resource: resource, IssuerAllowedBy: mcp.IssuerAudienceSetting}
	if got, _ := audiences.of(resource); got != want || mcp.IssuerAudienceSetting != "mcp.accept-issuer-audience" {
		t.Errorf("the endpoint asked for %+v, want %+v", got, want)
	}
}

// The public URL must be acceptable as a resource: the platform issues tokens for nothing else.
func TestThePublicURLMustBeAResource(t *testing.T) {
	t.Parallel()
	for url, want := range map[string]string{
		"http://things.example.com/mcp":     "must use https (http only on localhost, 127.0.0.1 or [::1])",
		"https://things.example.com/{tool}": "has a character in its path that must be percent-encoded",
		"https://things.example.com/mcp?x":  "must carry no user, query or fragment",
	} {
		_, err := start(t, rigOptions{env: map[string]string{"MCP_PUBLIC_URL": url}})
		if got := problemsOf(t, err); !strings.Contains(got, "key 'mcp.public-url'") || !strings.Contains(got, want) {
			t.Errorf("%s:\n%s", url, got)
		}
	}
	if _, err := start(t, rigOptions{env: map[string]string{"MCP_PUBLIC_URL": "http://127.0.0.1:8080/mcp"}}); err != nil {
		t.Errorf("http on a loopback address in test: %v", err)
	}
}

// ProtectedResource is what the flowcatalyst module syncs: the canonical public URL and the
// application's name, only while the endpoint is enabled.
func TestTheProtectedResourceToSync(t *testing.T) {
	t.Parallel()
	r := mustStart(t, rigOptions{env: map[string]string{"MCP_PUBLIC_URL": "https://Things.Example.com:443/mcp"}})
	d := r.declared
	got, ok, err := d.ProtectedResource(r.boot)
	if err != nil || !ok || got != (mcp.ProtectedResource{URI: "https://things.example.com/mcp", Name: "things tools"}) {
		t.Errorf("enabled: %+v %v %v", got, ok, err)
	}
	off := mustStart(t, rigOptions{noLim: true, env: map[string]string{"MCP_ENABLED": "false", "MCP_PUBLIC_URL": ""}})
	if got, ok, err := off.declared.ProtectedResource(off.boot); ok || err != nil || got != (mcp.ProtectedResource{}) {
		t.Errorf("disabled: %+v %v %v", got, ok, err)
	}
}
