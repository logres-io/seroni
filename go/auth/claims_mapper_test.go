package auth_test

import (
	"context"
	"testing"
	"time"

	"github.com/flowcatalyst/framework/go/auth"
	"github.com/flowcatalyst/framework/go/auth/authtest"
	"github.com/flowcatalyst/framework/go/fw"
	"github.com/flowcatalyst/framework/go/fwtest"
)

func TestCustomClaimsMapperAndStandaloneOIDCAccessToken(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
	clock := fwtest.NewClock(now)
	idp := authtest.Start(clock)
	t.Cleanup(idp.Close)

	// Standard OIDC access token (e.g. Keycloak / Entra ID): custom audience, no token_use claim,
	// roles nested under realm_access.roles and tenant under tid.
	raw := idp.AccessToken(map[string]any{
		"sub":       "kc_user_42",
		"aud":       "https://api.orders.example",
		"token_use": nil,
		"email":     "ada@example.com",
		"name":      "Ada Lovelace",
		"tid":       "tenant-acme",
		"realm_access": map[string]any{
			"roles": []any{"orders-admin", "orders-viewer"},
		},
	})

	// Default verifier refuses because aud != issuer and token_use != "api".
	defaultVerifier, err := auth.NewPlatformTokens(idp.Issuer(), 5*time.Second, clock, nil, auth.AllowPlainHTTP())
	if err != nil {
		t.Fatal(err)
	}
	if res, ok := defaultVerifier.Verify(context.Background(), raw).(auth.Invalid); !ok || res.Reason != "aud" {
		t.Fatalf("default verifier got %#v, want Invalid{aud}", res)
	}

	// Custom mapper + standalone audience + no required token_use accepts and maps claims.
	mapper := func(c map[string]any, _ bool) (auth.Principal, bool) {
		sub, _ := c["sub"].(string)
		if sub == "" {
			return auth.Principal{}, false
		}
		name, _ := c["name"].(string)
		email, _ := c["email"].(string)
		tid, _ := c["tid"].(string)
		var roles []string
		if ra, ok := c["realm_access"].(map[string]any); ok {
			if rawRoles, ok := ra["roles"].([]any); ok {
				for _, r := range rawRoles {
					if s, ok := r.(string); ok {
						roles = append(roles, s)
					}
				}
			}
		}
		return auth.Principal{
			ID:         sub,
			Kind:       fw.PrincipalUser,
			Name:       name,
			Email:      email,
			HomeClient: tid,
			Clients:    []string{tid},
			Roles:      roles,
		}, true
	}

	standaloneVerifier, err := auth.NewPlatformTokens(
		idp.Issuer(), 5*time.Second, clock, nil,
		auth.AllowPlainHTTP(),
		auth.TokensAudience("https://api.orders.example"),
		auth.TokensRequireTokenUse(""),
		auth.TokensClaimsMapper(mapper),
	)
	if err != nil {
		t.Fatal(err)
	}
	res := standaloneVerifier.Verify(context.Background(), raw)
	valid, ok := res.(auth.Valid)
	if !ok {
		t.Fatalf("standalone verifier got %#v, want Valid", res)
	}
	p := valid.Token.Principal
	if p.ID != "kc_user_42" || p.HomeClient != "tenant-acme" || p.Name != "Ada Lovelace" || p.Email != "ada@example.com" {
		t.Fatalf("unexpected principal: %+v", p)
	}
	if len(p.Roles) != 2 || p.Roles[0] != "orders-admin" || p.Roles[1] != "orders-viewer" {
		t.Fatalf("unexpected roles: %v", p.Roles)
	}
}
