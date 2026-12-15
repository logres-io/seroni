package auth

import (
	"crypto/mldsa"
	"encoding/base64"
	"encoding/json/v2"
	"strings"
	"testing"

	"seroni.logres.io/go/auth/authtest"
)

// signMLDSA is a compact ML-DSA-65 token signed by the test itself (pure, empty context).
func signMLDSA(t *testing.T, key *mldsa.PrivateKey, header, claims map[string]any) string {
	t.Helper()
	signed := tokenPart(header) + "." + tokenPart(claims)
	sig, err := key.Sign(nil, []byte(signed), nil)
	if err != nil {
		t.Fatal(err)
	}
	return signed + "." + b64Bytes(sig)
}

func TestMLDSALoginIsAccepted(t *testing.T) {
	f := newRP(t, "")
	f.provider.SignWithMLDSA(true)
	idToken, _, _ := f.login()
	if h := b64Decode(t, strings.Split(idToken, ".")[0]); !strings.Contains(h, `"ML-DSA-65"`) {
		t.Fatalf("the provider did not sign with ML-DSA-65: %s", h)
	}
	if v := f.accepted(); v.principal.ID != "prn_USER1" {
		t.Fatalf("%+v", v.principal)
	}
}

func TestMLDSAAccessTokenIsAccepted(t *testing.T) {
	f := newTokens(t)
	f.provider.SignWithMLDSA(true)
	a := f.valid(t, f.provider.AccessToken(map[string]any{"sub": "prn_PQ"}))
	if a.Principal.ID != "prn_PQ" {
		t.Fatalf("%+v", a.Principal)
	}
	// both algorithms side by side: the RSA key still verifies RS256 tokens
	f.provider.SignWithMLDSA(false)
	f.valid(t, f.provider.AccessToken(nil))
}

func TestMLDSARefusals(t *testing.T) {
	for _, c := range []struct {
		name   string
		pq     bool
		setup  func(p *authtest.Provider)
		reason string
	}{
		{"EdDSA header", true, func(p *authtest.Provider) { p.IDTokenHeaderChanges(map[string]any{"alg": "EdDSA"}) }, "alg"},
		{"ES256 header", true, func(p *authtest.Provider) { p.IDTokenHeaderChanges(map[string]any{"alg": "ES256"}) }, "alg"},
		{"ML-DSA-44 header", true, func(p *authtest.Provider) { p.IDTokenHeaderChanges(map[string]any{"alg": "ML-DSA-44"}) }, "alg"},
		{"ML-DSA-87 header", true, func(p *authtest.Provider) { p.IDTokenHeaderChanges(map[string]any{"alg": "ML-DSA-87"}) }, "alg"},
		{"lower-case ml-dsa-65", true, func(p *authtest.Provider) { p.IDTokenHeaderChanges(map[string]any{"alg": "ml-dsa-65"}) }, "alg"},
		{"none", true, func(p *authtest.Provider) { p.IDTokenSigning(authtest.SigningNone) }, "alg"},
		{"HS256", true, func(p *authtest.Provider) { p.IDTokenSigning(authtest.SigningHS256WithPublicKey) }, "alg"},
		{"ML-DSA token naming the RSA key", true, func(p *authtest.Provider) {
			p.IDTokenHeaderChanges(map[string]any{"kid": p.RSAKeyID()})
		}, "signature"},
		{"RS256 token naming the ML-DSA key", false, func(p *authtest.Provider) {
			p.IDTokenHeaderChanges(map[string]any{"kid": p.MLDSAKeyID()})
		}, "signature"},
		{"3308 byte signature", true, func(p *authtest.Provider) { p.IDTokenSigning(authtest.SigningShortSignature) }, "signature"},
		{"3310 byte signature", true, func(p *authtest.Provider) { p.IDTokenSigning(authtest.SigningLongSignature) }, "signature"},
		{"tampered payload", true, func(p *authtest.Provider) { p.IDTokenSigning(authtest.SigningTamperedPayload) }, "signature"},
		{"tampered signature", true, func(p *authtest.Provider) { p.IDTokenSigning(authtest.SigningTamperedSignature) }, "signature"},
		{"other ML-DSA key under the published kid", true, func(p *authtest.Provider) { p.IDTokenSigning(authtest.SigningOtherKey) }, "signature"},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newRP(t, "")
			f.provider.EnableMLDSA()
			f.provider.SignWithMLDSA(c.pq)
			c.setup(f.provider)
			f.refused(c.reason)
		})
	}
}

func TestMLDSASignatureIs3309Bytes(t *testing.T) {
	f := newTokens(t)
	f.provider.SignWithMLDSA(true)
	token := f.provider.AccessToken(nil)
	sig, ok := decodeB64(strings.Split(token, ".")[2])
	if !ok || len(sig) != 3309 {
		t.Fatalf("signature of %d bytes", len(sig))
	}
	f.valid(t, token)
}

func TestMLDSAKeysAreFilteredByTheContract(t *testing.T) {
	for _, c := range []struct {
		name string
		jwk  func(pub []byte) map[string]any
	}{
		{"alg absent", func(pub []byte) map[string]any {
			return map[string]any{"kty": "AKP", "use": "sig", "kid": "pq-x", "pub": b64Bytes(pub)}
		}},
		{"alg ML-DSA-44", func(pub []byte) map[string]any {
			return map[string]any{"kty": "AKP", "alg": "ML-DSA-44", "use": "sig", "kid": "pq-x", "pub": b64Bytes(pub)}
		}},
		{"pub of 1951 bytes", func(pub []byte) map[string]any {
			return map[string]any{"kty": "AKP", "alg": "ML-DSA-65", "use": "sig", "kid": "pq-x", "pub": b64Bytes(pub[:1951])}
		}},
		{"pub of 1953 bytes", func(pub []byte) map[string]any {
			return map[string]any{"kty": "AKP", "alg": "ML-DSA-65", "use": "sig", "kid": "pq-x", "pub": b64Bytes(append(append([]byte{}, pub...), 0))}
		}},
		{"a priv member", func(pub []byte) map[string]any {
			return map[string]any{"kty": "AKP", "alg": "ML-DSA-65", "use": "sig", "kid": "pq-x", "pub": b64Bytes(pub), "priv": "AAAA"}
		}},
		{"use enc", func(pub []byte) map[string]any {
			return map[string]any{"kty": "AKP", "alg": "ML-DSA-65", "use": "enc", "kid": "pq-x", "pub": b64Bytes(pub)}
		}},
		{"no kid", func(pub []byte) map[string]any {
			return map[string]any{"kty": "AKP", "alg": "ML-DSA-65", "use": "sig", "pub": b64Bytes(pub)}
		}},
		{"kty OKP", func(pub []byte) map[string]any {
			return map[string]any{"kty": "OKP", "alg": "ML-DSA-65", "use": "sig", "kid": "pq-x", "pub": b64Bytes(pub)}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newTokens(t)
			key, err := mldsa.GenerateKey(mldsa.MLDSA65())
			if err != nil {
				t.Fatal(err)
			}
			f.provider.ExtraKeys(c.jwk(key.PublicKey().Bytes()))
			claims := map[string]any{"iss": f.provider.Issuer(), "aud": f.provider.Issuer(), "sub": "prn_X", "token_use": "api", "exp": start.Unix() + 3600}
			token := signMLDSA(t, key, map[string]any{"alg": "ML-DSA-65", "kid": "pq-x"}, claims)
			if got := f.invalid(t, token); got != "unknown_kid" {
				t.Fatalf("reason %q, want unknown_kid", got)
			}
		})
	}
	t.Run("the same key, well formed, is kept", func(t *testing.T) {
		f := newTokens(t)
		key, err := mldsa.GenerateKey(mldsa.MLDSA65())
		if err != nil {
			t.Fatal(err)
		}
		f.provider.ExtraKeys(map[string]any{"kty": "AKP", "alg": "ML-DSA-65", "kid": "pq-x", "pub": b64Bytes(key.PublicKey().Bytes())})
		claims := map[string]any{"iss": f.provider.Issuer(), "aud": f.provider.Issuer(), "sub": "prn_X", "token_use": "api", "exp": start.Unix() + 3600}
		f.valid(t, signMLDSA(t, key, map[string]any{"alg": "ML-DSA-65", "kid": "pq-x"}, claims))
	})
}

func tokenPart(m map[string]any) string {
	b, err := json.Marshal(m)
	if err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func b64Bytes(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func b64Decode(t *testing.T, s string) string {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
