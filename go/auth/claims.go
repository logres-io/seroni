package auth

import (
	"crypto/subtle"
	"slices"
	"strings"
	"time"

	"github.com/flowcatalyst/framework/go/fw"
)

// kindOf is the principal kind a type claim names; anything but SERVICE is a user.
func kindOf(t string) fw.PrincipalKind {
	if t == "SERVICE" {
		return fw.PrincipalService
	}
	return fw.PrincipalUser
}

// same compares two strings in constant time.
func same(a, b string) bool { return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1 }

// checkIDToken applies steps 5 to 12 of contract section 5.5 and returns the refusal reason, "" when
// the token is acceptable.
func checkIDToken(claims claimSet, issuer, clientID, nonce string, now time.Time) string {
	if text(claims, "iss") != issuer {
		return "iss"
	}
	aud := claims["aud"]
	audiences := texts(aud)
	_, isString := aud.(string)
	_, isArray := aud.([]any)
	if aud == nil || (!isString && !isArray) || !slices.Contains(audiences, clientID) {
		return "aud"
	}
	azp, hasAzp := claims["azp"]
	if isArray && len(audiences) > 1 && !hasAzp {
		return "azp"
	}
	if hasAzp {
		if s, ok := azp.(string); !ok || s != clientID {
			return "azp"
		}
	}
	if r := times(claims, now); r != "" {
		return r
	}
	presented := text(claims, "nonce")
	if presented == "" || !same(presented, nonce) {
		return "nonce"
	}
	if text(claims, "sub") == "" {
		return "sub"
	}
	if _, has := claims["token_use"]; has {
		return "token_use"
	}
	return ""
}

// ClaimsMapper translates a verified JWT's raw claim map into a [Principal]. withScopes is true
// for access tokens and false for ID tokens. Return (_, false) to refuse the token with reason
// "sub".
//
// The default mapper ([DefaultClaimsMapper]) reads FlowCatalyst's claim layout (type, tier,
// client_id, clients, applications, roles). Pass [WithClaimsMapper] / [TokensClaimsMapper] when
// authenticating against a standalone OIDC provider (Keycloak, Auth0, Entra ID, Cognito, etc.).
type ClaimsMapper func(claims map[string]any, withScopes bool) (Principal, bool)

// DefaultClaimsMapper is the built-in [ClaimsMapper] for FlowCatalyst tokens.
func DefaultClaimsMapper(claims map[string]any, withScopes bool) (Principal, bool) {
	return principalOf(claims, withScopes)
}

// checkAccessToken applies contract section 5.6 to an access token's claims: aud must contain one
// of audiences (the issuer on an ordinary route; a resource's URI on a route of that resource, MCP
// contract section 4.4). When requiredTokenUse is non-empty (default "api"), token_use must equal
// it; an empty string disables the token_use check for standard OIDC providers that omit it.
func checkAccessToken(claims claimSet, issuer string, audiences []string, requiredTokenUse string, now time.Time) string {
	if text(claims, "iss") != issuer {
		return "iss"
	}
	aud := claims["aud"]
	_, isString := aud.(string)
	_, isArray := aud.([]any)
	if aud == nil || (!isString && !isArray) || !slices.ContainsFunc(audiences, func(a string) bool { return slices.Contains(texts(aud), a) }) {
		return "aud"
	}
	if r := times(claims, now); r != "" {
		return r
	}
	if requiredTokenUse != "" && text(claims, "token_use") != requiredTokenUse {
		return "token_use"
	}
	if text(claims, "sub") == "" {
		return "sub"
	}
	return ""
}

// principalOf is the principal a checked token describes; scopes only from an access token. The
// second result is false when sub is not a usable principal id.
func principalOf(claims claimSet, withScopes bool) (Principal, bool) {
	sub := text(claims, "sub")
	if strings.TrimSpace(sub) == "" {
		return Principal{}, false
	}
	scopes := []string{}
	if withScopes {
		for s := range strings.SplitSeq(text(claims, "scope"), " ") {
			if strings.TrimSpace(s) != "" && !slices.Contains(scopes, s) {
				scopes = append(scopes, s)
			}
		}
	}
	return Principal{
		ID:           sub,
		Kind:         kindOf(text(claims, "type")),
		Name:         text(claims, "name"),
		Email:        text(claims, "email"),
		Tier:         text(claims, "tier"),
		HomeClient:   text(claims, "client_id"),
		Clients:      texts(claims["clients"]),
		Applications: texts(claims["applications"]),
		Roles:        texts(claims["roles"]),
		Scopes:       scopes,
	}, true
}
