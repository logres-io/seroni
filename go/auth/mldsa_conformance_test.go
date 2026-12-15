package auth

import (
	"crypto"
	"crypto/mldsa"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"os"
	"testing"
	"time"

	"seroni.logres.io/go/fwtest"
)

// The vector file conformance/auth/mldsa-token.json: a fixed key set (one RSA key, one ML-DSA-65
// key), a fixed now, and access tokens with the answer each must get. Java runs the same file
// (MlDsaTokenConformanceTest). Regenerate with FC_WRITE_VECTORS=1 go test ./auth -run MLDSATokenVectorsWrite;
// only the public keys are written.
const mldsaVectorFile = "../../conformance/auth/mldsa-token.json"

type mldsaVector struct {
	Description string            `json:"description"`
	HowToRun    string            `json:"howToRun"`
	Issuer      string            `json:"issuer"`
	Now         string            `json:"now"`
	JWKS        map[string]any    `json:"jwks"`
	Cases       []mldsaVectorCase `json:"cases"`
}

type mldsaVectorCase struct {
	Name   string `json:"name"`
	Token  string `json:"token"`
	Expect string `json:"expect"`
}

func TestMLDSATokenVectors(t *testing.T) {
	raw, err := os.ReadFile(mldsaVectorFile)
	if err != nil {
		t.Fatal(err)
	}
	var v mldsaVector
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Cases) < 8 {
		t.Fatalf("only %d cases", len(v.Cases))
	}
	now, err := time.Parse(time.RFC3339, v.Now)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range v.Cases {
		t.Run(c.Name, func(t *testing.T) {
			clock := fwtest.NewClock(now)
			p, err := newPlatform(v.Issuer, time.Second, clock, nil, false)
			if err != nil {
				t.Fatal(err)
			}
			list, _ := v.JWKS["keys"].([]any)
			for _, e := range list { // the keys are "already read": nothing is fetched
				jwk := e.(map[string]any)
				kid, _ := jwk["kid"].(string)
				k := p.signingKey(jwk)
				if k == nil {
					t.Fatalf("key %s is not kept", kid)
				}
				p.keys[kid] = k
			}
			p.fetchedAt = &now
			var got string
			switch r := (&PlatformTokens{platform: p, clock: clock}).Verify(t.Context(), c.Token).(type) {
			case Valid:
				got = "valid"
			case Invalid:
				got = r.Reason
			case Unavailable:
				got = "unavailable"
			}
			if got != c.Expect {
				t.Fatalf("got %q, want %q", got, c.Expect)
			}
		})
	}
}

func TestMLDSATokenVectorsWrite(t *testing.T) {
	if os.Getenv("FC_WRITE_VECTORS") != "1" {
		t.Skip("set FC_WRITE_VECTORS=1 to regenerate " + mldsaVectorFile)
	}
	const issuer = "https://platform.example.test"
	now := time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC)
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	pq, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		t.Fatal(err)
	}
	const rsaKid, pqKid = "vec-rsa-1", "vec-mldsa-1"
	claims := func(exp time.Time) map[string]any {
		return map[string]any{
			"iss": issuer, "aud": issuer, "sub": "prn_VECTOR1", "type": "SERVICE", "tier": "ANCHOR", "token_use": "api",
			"scope": "", "clients": []any{"*"}, "azp": "vector-client",
			"iat": now.Unix(), "nbf": now.Unix(), "exp": exp.Unix(),
		}
	}
	hdr := func(alg, kid string) map[string]any { return map[string]any{"alg": alg, "typ": "JWT", "kid": kid} }
	enc := func(m map[string]any) string {
		b, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return b64Bytes(b)
	}
	signRS := func(h, c map[string]any) string {
		signed := enc(h) + "." + enc(c)
		sum := sha256.Sum256([]byte(signed))
		sig, err := rsa.SignPKCS1v15(rand.Reader, rsaKey, crypto.SHA256, sum[:])
		if err != nil {
			t.Fatal(err)
		}
		return signed + "." + b64Bytes(sig)
	}
	signPQ := func(h, c map[string]any) (string, []byte) {
		signed := enc(h) + "." + enc(c)
		sig, err := pq.Sign(nil, []byte(signed), nil)
		if err != nil {
			t.Fatal(err)
		}
		return signed + "." + b64Bytes(sig), sig
	}
	valid := claims(now.Add(time.Hour))
	pqToken, pqSig := signPQ(hdr("ML-DSA-65", pqKid), valid)
	if len(pqSig) == 0 {
		t.Fatal("empty ML-DSA-65 signature")
	}
	rsToken := signRS(hdr("RS256", rsaKid), valid)
	crossPQ, _ := signPQ(hdr("ML-DSA-65", rsaKid), valid)
	crossRS := signRS(hdr("RS256", pqKid), valid)
	short := enc(hdr("ML-DSA-65", pqKid)) + "." + enc(valid) + "." + b64Bytes(pqSig[:len(pqSig)-1])
	long := enc(hdr("ML-DSA-65", pqKid)) + "." + enc(valid) + "." + b64Bytes(append(append([]byte{}, pqSig...), 0))
	tampered := enc(hdr("ML-DSA-65", pqKid)) + "." + enc(func() map[string]any { m := claims(now.Add(time.Hour)); m["sub"] = "prn_OTHER"; return m }()) + "." + b64Bytes(pqSig)
	eddsa, _ := signPQ(hdr("EdDSA", pqKid), valid)
	expired, _ := signPQ(hdr("ML-DSA-65", pqKid), claims(now.Add(-2*time.Minute)))
	v := mldsaVector{
		Description: "Access tokens verified against a fixed key set holding one RSA key and one ML-DSA-65 (FIPS 204) key " +
			"(sessions contract 5.2 and 5.5). Setup: issuer and audience are 'issuer'; the keys of 'jwks' are already read; " +
			"the clock is 'now'. Each case is a compact bearer token; 'expect' is 'valid' or the refusal reason " +
			"(details.reason of INVALID_TOKEN). ML-DSA-65 is pure (not pre-hash) with the empty context over the ASCII bytes " +
			"of '<header>.<payload>'; its signature is exactly 3309 bytes. The file holds public keys only.",
		HowToRun: "Build the key set from jwks.keys with the platform's key reader (an RSA key and an AKP key must both be kept), " +
			"set the clock to now, and run each token through the verifier's access-token check (compact JWS checks, then " +
			"iss, aud, time and token_use claims). Compare the answer with expect: 'valid' for a Valid result, else the " +
			"Invalid reason.",
		Issuer: issuer, Now: now.Format(time.RFC3339),
		JWKS: map[string]any{"keys": []any{
			map[string]any{"kty": "RSA", "use": "sig", "alg": "RS256", "kid": rsaKid, "n": b64Bytes(rsaKey.N.Bytes()), "e": b64Bytes([]byte{1, 0, 1})},
			map[string]any{"kty": "AKP", "use": "sig", "alg": "ML-DSA-65", "kid": pqKid, "pub": b64Bytes(pq.PublicKey().Bytes())},
		}},
		Cases: []mldsaVectorCase{
			{"valid_ml_dsa_65", pqToken, "valid"},
			{"valid_rs256", rsToken, "valid"},
			{"ml_dsa_65_token_naming_the_rsa_key", crossPQ, "signature"},
			{"rs256_token_naming_the_ml_dsa_key", crossRS, "signature"},
			{"ml_dsa_65_signature_of_3308_bytes", short, "signature"},
			{"ml_dsa_65_signature_of_3310_bytes", long, "signature"},
			{"ml_dsa_65_tampered_payload", tampered, "signature"},
			{"eddsa_header", eddsa, "alg"},
			{"expired_ml_dsa_65", expired, "expired"},
		},
	}
	out, err := json.Marshal(v, json.Deterministic(true), jsontext.Multiline(true), jsontext.WithIndent("  "))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mldsaVectorFile, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}
