package filesign

import (
	"context"
	"crypto"
	"crypto/ed25519"
	"crypto/mldsa"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"seroni.logres.io/go/fw"
)

const (
	minRSAModulusBits = 2048
	mldsa65PubBytes   = 1952
	mldsa65SigBytes   = 3309
	maxJWKSBodyBytes  = 1 << 20
)

// SigningKey holds a private key for outbound fc-file-sig/v1 signing.
type SigningKey struct {
	KID   string
	Alg   string
	ed    ed25519.PrivateKey
	rsa   *rsa.PrivateKey
	mldsa *mldsa.PrivateKey
}

// PublicKey holds a public key for inbound fc-file-sig/v1 verification.
type PublicKey struct {
	KID   string
	Alg   string
	ed    ed25519.PublicKey
	rsa   *rsa.PublicKey
	mldsa *mldsa.PublicKey
}

// NewEd25519SigningKey wraps an Ed25519 private key.
func NewEd25519SigningKey(kid string, priv ed25519.PrivateKey) (*SigningKey, error) {
	if err := ValidateKID(kid); err != nil {
		return nil, err
	}
	if len(priv) != ed25519.PrivateKeySize {
		return nil, errors.New("filesign: invalid Ed25519 private key size")
	}
	cp := make(ed25519.PrivateKey, len(priv))
	copy(cp, priv)
	return &SigningKey{KID: kid, Alg: AlgEdDSA, ed: cp}, nil
}

// NewRSASigningKey wraps an RSA private key (modulus >= 2048 bits).
func NewRSASigningKey(kid string, priv *rsa.PrivateKey) (*SigningKey, error) {
	if err := ValidateKID(kid); err != nil {
		return nil, err
	}
	if priv == nil || priv.N == nil || priv.N.BitLen() < minRSAModulusBits {
		return nil, fmt.Errorf("filesign: RSA key must be at least %d bits", minRSAModulusBits)
	}
	if priv.E < 3 || priv.E%2 == 0 {
		return nil, fmt.Errorf("filesign: RSA key has invalid public exponent %d", priv.E)
	}
	return &SigningKey{KID: kid, Alg: AlgRS256, rsa: priv}, nil
}

// NewMLDSA65SigningKey wraps a FIPS 204 ML-DSA-65 private key.
func NewMLDSA65SigningKey(kid string, priv *mldsa.PrivateKey) (*SigningKey, error) {
	if err := ValidateKID(kid); err != nil {
		return nil, err
	}
	if priv == nil || len(priv.PublicKey().Bytes()) != mldsa.MLDSA65().PublicKeySize() {
		return nil, errors.New("filesign: key must be ML-DSA-65")
	}
	return &SigningKey{KID: kid, Alg: AlgMLDSA65, mldsa: priv}, nil
}

// GenerateEd25519Key generates a new Ed25519 signing key.
func GenerateEd25519Key(kid string) (*SigningKey, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return NewEd25519SigningKey(kid, priv)
}

// GenerateRSAKey generates a new 2048-bit (or larger) RSA signing key.
func GenerateRSAKey(kid string, bits int) (*SigningKey, error) {
	if bits < minRSAModulusBits {
		bits = minRSAModulusBits
	}
	priv, err := rsa.GenerateKey(rand.Reader, bits)
	if err != nil {
		return nil, err
	}
	return NewRSASigningKey(kid, priv)
}

// GenerateMLDSA65Key generates a new FIPS 204 ML-DSA-65 signing key.
func GenerateMLDSA65Key(kid string) (*SigningKey, error) {
	priv, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		return nil, err
	}
	return NewMLDSA65SigningKey(kid, priv)
}

// ParsePrivateKeyPEM parses a PKCS#8 (or PKCS#1 RSA) PEM private key for Ed25519, RSA, or ML-DSA-65.
func ParsePrivateKeyPEM(kid string, pemBytes []byte) (*SigningKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("filesign: no PEM block found")
	}
	if block.Type == "RSA PRIVATE KEY" {
		k, err := x509.ParsePKCS1PrivateKey(block.Bytes)
		if err != nil {
			return nil, fmt.Errorf("filesign: parse PKCS#1 RSA key: %w", err)
		}
		return NewRSASigningKey(kid, k)
	}
	raw, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("filesign: parse PKCS#8 private key: %w", err)
	}
	switch k := raw.(type) {
	case ed25519.PrivateKey:
		return NewEd25519SigningKey(kid, k)
	case *rsa.PrivateKey:
		return NewRSASigningKey(kid, k)
	case *mldsa.PrivateKey:
		return NewMLDSA65SigningKey(kid, k)
	default:
		return nil, fmt.Errorf("filesign: unsupported private key type %T", raw)
	}
}

// MarshalPrivateKeyPEM encodes the signing key as a PKCS#8 PEM block.
func (k *SigningKey) MarshalPrivateKeyPEM() ([]byte, error) {
	var raw any
	switch k.Alg {
	case AlgEdDSA:
		raw = k.ed
	case AlgRS256:
		raw = k.rsa
	case AlgMLDSA65:
		raw = k.mldsa
	default:
		return nil, fmt.Errorf("filesign: unsupported alg %q", k.Alg)
	}
	der, err := x509.MarshalPKCS8PrivateKey(raw)
	if err != nil {
		return nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

// Public returns the corresponding PublicKey.
func (k *SigningKey) Public() *PublicKey {
	switch k.Alg {
	case AlgEdDSA:
		pub := k.ed.Public().(ed25519.PublicKey)
		cp := make(ed25519.PublicKey, len(pub))
		copy(cp, pub)
		return &PublicKey{KID: k.KID, Alg: AlgEdDSA, ed: cp}
	case AlgRS256:
		return &PublicKey{KID: k.KID, Alg: AlgRS256, rsa: &k.rsa.PublicKey}
	case AlgMLDSA65:
		return &PublicKey{KID: k.KID, Alg: AlgMLDSA65, mldsa: k.mldsa.PublicKey()}
	default:
		return nil
	}
}

func (k *SigningKey) signMessage(msg []byte) ([]byte, error) {
	switch k.Alg {
	case AlgEdDSA:
		return ed25519.Sign(k.ed, msg), nil
	case AlgRS256:
		sum := sha256.Sum256(msg)
		return rsa.SignPKCS1v15(rand.Reader, k.rsa, crypto.SHA256, sum[:])
	case AlgMLDSA65:
		return k.mldsa.Sign(nil, msg, nil)
	default:
		return nil, fmt.Errorf("filesign: unsupported signing alg %q", k.Alg)
	}
}

func (p *PublicKey) verifyMessage(msg, sig []byte) bool {
	switch p.Alg {
	case AlgEdDSA:
		return len(sig) == ed25519.SignatureSize && ed25519.Verify(p.ed, msg, sig)
	case AlgRS256:
		sum := sha256.Sum256(msg)
		return rsa.VerifyPKCS1v15(p.rsa, crypto.SHA256, sum[:], sig) == nil
	case AlgMLDSA65:
		return len(sig) == mldsa65SigBytes && mldsa.Verify(p.mldsa, msg, sig, nil) == nil
	default:
		return false
	}
}

// JWK returns the public key in standard JSON Web Key representation (RFC 7517 / 8037 / 9964).
func (p *PublicKey) JWK() map[string]any {
	switch p.Alg {
	case AlgEdDSA:
		return map[string]any{
			"kty": "OKP",
			"crv": "Ed25519",
			"use": "sig",
			"alg": AlgEdDSA,
			"kid": p.KID,
			"x":   encodeB64(p.ed),
		}
	case AlgRS256:
		eBytes := big.NewInt(int64(p.rsa.E)).Bytes()
		return map[string]any{
			"kty": "RSA",
			"use": "sig",
			"alg": AlgRS256,
			"kid": p.KID,
			"n":   encodeB64(p.rsa.N.Bytes()),
			"e":   encodeB64(eBytes),
		}
	case AlgMLDSA65:
		return map[string]any{
			"kty": "AKP",
			"use": "sig",
			"alg": AlgMLDSA65,
			"kid": p.KID,
			"pub": encodeB64(p.mldsa.Bytes()),
		}
	default:
		return nil
	}
}

// ParseJWK parses one public JWK (EdDSA OKP, RS256 RSA >= 2048-bit, or ML-DSA-65 AKP).
// Returns (nil, nil) for unsupported/ignored key types (e.g. use="enc"), or an error for
// malformed keys of a supported type.
func ParseJWK(jwk map[string]any) (*PublicKey, error) {
	kid, _ := jwk["kid"].(string)
	if err := ValidateKID(kid); err != nil {
		return nil, nil
	}
	if use, ok := jwk["use"].(string); ok && use != "" && use != "sig" {
		return nil, nil
	}
	kty, _ := jwk["kty"].(string)
	switch kty {
	case "OKP":
		crv, _ := jwk["crv"].(string)
		alg, _ := jwk["alg"].(string)
		if crv != "Ed25519" || (alg != "" && alg != AlgEdDSA) {
			return nil, nil
		}
		if _, hasPriv := jwk["d"]; hasPriv {
			return nil, errors.New("filesign: JWK must not carry private member d")
		}
		xStr, _ := jwk["x"].(string)
		raw, err := decodeB64(xStr)
		if err != nil || len(raw) != ed25519.PublicKeySize {
			return nil, fmt.Errorf("filesign: invalid Ed25519 JWK %q", kid)
		}
		return &PublicKey{KID: kid, Alg: AlgEdDSA, ed: ed25519.PublicKey(raw)}, nil

	case "RSA":
		alg, _ := jwk["alg"].(string)
		if alg != "" && alg != AlgRS256 {
			return nil, nil
		}
		if _, hasPriv := jwk["d"]; hasPriv {
			return nil, errors.New("filesign: JWK must not carry private member d")
		}
		nStr, _ := jwk["n"].(string)
		eStr, _ := jwk["e"].(string)
		nb, err1 := decodeB64(nStr)
		eb, err2 := decodeB64(eStr)
		if err1 != nil || err2 != nil || len(nb) == 0 || len(eb) == 0 {
			return nil, fmt.Errorf("filesign: invalid RSA JWK %q", kid)
		}
		n := new(big.Int).SetBytes(nb)
		e := new(big.Int).SetBytes(eb)
		if n.BitLen() < minRSAModulusBits || !e.IsInt64() {
			return nil, fmt.Errorf("filesign: RSA JWK %q modulus under %d bits or bad exponent", kid, minRSAModulusBits)
		}
		eVal := e.Int64()
		if eVal < 3 || eVal > 1<<31-1 || eVal%2 == 0 {
			return nil, fmt.Errorf("filesign: RSA JWK %q invalid public exponent %d (must be odd and >= 3)", kid, eVal)
		}
		return &PublicKey{KID: kid, Alg: AlgRS256, rsa: &rsa.PublicKey{N: n, E: int(eVal)}}, nil

	case "AKP":
		alg, _ := jwk["alg"].(string)
		if alg != AlgMLDSA65 {
			return nil, nil
		}
		if _, hasPriv := jwk["priv"]; hasPriv {
			return nil, errors.New("filesign: AKP JWK must not carry private member priv")
		}
		pubStr, _ := jwk["pub"].(string)
		raw, err := decodeB64(pubStr)
		if err != nil || len(raw) != mldsa65PubBytes {
			return nil, fmt.Errorf("filesign: invalid ML-DSA-65 JWK %q", kid)
		}
		pub, err := mldsa.NewPublicKey(mldsa.MLDSA65(), raw)
		if err != nil {
			return nil, fmt.Errorf("filesign: parse ML-DSA-65 JWK %q: %w", kid, err)
		}
		return &PublicKey{KID: kid, Alg: AlgMLDSA65, mldsa: pub}, nil

	default:
		return nil, nil
	}
}

// KeySource resolves a public key by kid (and optionally refetches on unknown kid).
type KeySource interface {
	Key(ctx context.Context, kid string) (*PublicKey, error)
}

// KeySet is an in-memory set of public keys indexed by kid.
type KeySet struct {
	mu   sync.RWMutex
	keys map[string]*PublicKey
	list []*PublicKey
}

// NewKeySet constructs a KeySet from public keys.
func NewKeySet(keys ...*PublicKey) (*KeySet, error) {
	ks := &KeySet{keys: make(map[string]*PublicKey, len(keys))}
	for _, k := range keys {
		if k == nil {
			continue
		}
		if err := ks.Add(k); err != nil {
			return nil, err
		}
	}
	return ks, nil
}

// Add inserts a public key into the set (refusing duplicate kids).
func (s *KeySet) Add(k *PublicKey) error {
	if k == nil {
		return errors.New("filesign: nil public key")
	}
	if err := ValidateKID(k.KID); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, exists := s.keys[k.KID]; exists {
		return fmt.Errorf("filesign: duplicate kid %q", k.KID)
	}
	s.keys[k.KID] = k
	s.list = append(s.list, k)
	return nil
}

// Key implements KeySource. Returns (nil, nil) when kid is not present.
func (s *KeySet) Key(_ context.Context, kid string) (*PublicKey, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.keys[kid], nil
}

// MarshalJWKS serializes the key set as a standard JWKS JSON object ({"keys":[...]}).
func (s *KeySet) MarshalJWKS() ([]byte, error) {
	s.mu.RLock()
	entries := make([]map[string]any, 0, len(s.list))
	for _, k := range s.list {
		entries = append(entries, k.JWK())
	}
	s.mu.RUnlock()
	return json.Marshal(map[string]any{"keys": entries})
}

// ParseJWKS parses a JWKS JSON document into a KeySet.
func ParseJWKS(data []byte) (*KeySet, error) {
	var doc struct {
		Keys []map[string]any `json:"keys"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		return nil, fmt.Errorf("filesign: parse JWKS: %w", err)
	}
	ks := &KeySet{keys: make(map[string]*PublicKey, len(doc.Keys))}
	for _, raw := range doc.Keys {
		k, err := ParseJWK(raw)
		if err != nil {
			return nil, err
		}
		if k == nil {
			continue
		}
		if err := ks.Add(k); err != nil {
			return nil, err
		}
	}
	return ks, nil
}

// JWKSFetcher is a caching HTTP KeySource for /.well-known/file-signing-keys.json.
type JWKSFetcher struct {
	url               string
	client            *http.Client
	allowInsecureHTTP bool
	ttl               time.Duration
	refetchMinWait    time.Duration
	now               func() time.Time

	fetchMu sync.Mutex
	mu      sync.RWMutex
	ks      *KeySet
	fetched time.Time
}

// NewJWKSFetcher creates a caching JWKS KeySource for url.
// When client is nil, a default HTTP client is used that refuses HTTP redirects and requires
// jwksURL to use the https:// scheme. Supplying a custom client allows http:// URLs (e.g.
// httptest.NewServer in tests) and caller-controlled transport/redirect policy.
func NewJWKSFetcher(jwksURL string, client *http.Client) *JWKSFetcher {
	allowInsecureHTTP := client != nil
	if client == nil {
		client = &http.Client{
			Timeout: 10 * time.Second,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return errors.New("filesign: HTTP redirects are not permitted for JWKS fetch")
			},
		}
	}
	return &JWKSFetcher{
		url:               jwksURL,
		client:            client,
		allowInsecureHTTP: allowInsecureHTTP,
		ttl:               time.Hour,
		refetchMinWait:    time.Minute,
		now:               func() time.Time { return fw.SystemClock().Now().UTC() },
	}
}

// Key looks up kid in the cached JWKS, refreshing if stale or on unknown kid (rate-limited).
func (f *JWKSFetcher) Key(ctx context.Context, kid string) (*PublicKey, error) {
	now := f.now()
	f.mu.RLock()
	ks, fetched := f.ks, f.fetched
	f.mu.RUnlock()

	if ks != nil && now.Sub(fetched) < f.ttl {
		if k, _ := ks.Key(ctx, kid); k != nil {
			return k, nil
		}
		if now.Sub(fetched) < f.refetchMinWait {
			return nil, nil
		}
	}

	if err := f.refresh(ctx); err != nil {
		if ks != nil {
			k, _ := ks.Key(ctx, kid)
			return k, nil
		}
		return nil, refuse(ReasonKeyUnavailable, "fetch JWKS %s: %v", f.url, err)
	}

	f.mu.RLock()
	ks = f.ks
	f.mu.RUnlock()
	if ks == nil {
		return nil, nil
	}
	return ks.Key(ctx, kid)
}

func (f *JWKSFetcher) refresh(ctx context.Context) error {
	f.fetchMu.Lock()
	defer f.fetchMu.Unlock()

	u, err := url.Parse(f.url)
	if err != nil || u.Host == "" {
		return fmt.Errorf("invalid JWKS URL %q", f.url)
	}
	if u.Scheme != "https" && (!f.allowInsecureHTTP || u.Scheme != "http") {
		return fmt.Errorf("JWKS URL %q must use https scheme", f.url)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, f.url, http.NoBody)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := f.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxJWKSBodyBytes+1))
	if err != nil {
		return err
	}
	if len(body) > maxJWKSBodyBytes {
		return errors.New("JWKS body exceeds 1 MiB limit")
	}
	ks, err := ParseJWKS(body)
	if err != nil {
		return err
	}
	f.mu.Lock()
	f.ks = ks
	f.fetched = f.now()
	f.mu.Unlock()
	return nil
}

// KeySetFromSigners builds a KeySet holding the public key of every signer.
func KeySetFromSigners(signers ...*SigningKey) (*KeySet, error) {
	pubs := make([]*PublicKey, 0, len(signers))
	for _, s := range signers {
		if s == nil {
			continue
		}
		pubs = append(pubs, s.Public())
	}
	return NewKeySet(pubs...)
}

// ParsePolicy parses a verification policy name ("", "classical", "hybrid", "pq").
func ParsePolicy(s string) (Policy, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "", string(PolicyClassical):
		return PolicyClassical, nil
	case string(PolicyHybrid):
		return PolicyHybrid, nil
	case string(PolicyPQ):
		return PolicyPQ, nil
	default:
		return "", fmt.Errorf("filesign: unknown verification policy %q", s)
	}
}
