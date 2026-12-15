package objectstore

import (
	"crypto/hmac"
	crand "crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
)

// The signed application routes of the memory and folder drivers (object-stores contract section
// 13). A URL is
//
//	{public-base-url}{path}/{store}?v=1&key=..&exp=..[&ct=..&len=..][&dl=..][&upload=..&part=..]&kid=..&sig=..
//
// and sig is the base64url (no padding) of HMAC-SHA256, with the key named by kid, over ten fields
// each followed by a line feed: the format name, the method, the store, the key, exp, the content
// type, the length, the download name, the upload id and the part number (empty where one does not
// apply).

// signedFormat is the first signed field and names the format's version.
const signedFormat = "fw-object-url-v1"

// ErrSignedURL is returned (wrapped) by [Stores.VerifySignedRequest] for a request that is not a
// URL this application signed: a missing or doubled parameter, the wrong shape for the method, an
// unknown key id, a signature that does not match, a store that is not served by the routes.
var ErrSignedURL = errors.New("not a valid signed URL")

// ErrSignedURLExpired is returned (wrapped) by [Stores.VerifySignedRequest] for a URL whose
// signature is right and whose expiry has passed.
var ErrSignedURLExpired = errors.New("the signed URL has expired")

// signingKey is one entry of object-stores.signed-urls.key.
type signingKey struct {
	kid    string
	secret []byte
}

// processKid is the key id of the key a process makes for itself when none is configured.
const processKid = "process"

// parseSigningKeys reads "<kid>:<base64url of 32 to 64 bytes>", comma-separated, the signing key
// first, at most two, kids [A-Za-z0-9._-]{1,64} and distinct. The error never contains key
// material.
func parseSigningKeys(text string) ([]signingKey, error) {
	var out []signingKey
	for entry := range strings.SplitSeq(text, ",") {
		kid, material, ok := strings.Cut(strings.TrimSpace(entry), ":")
		if !ok || !validKid(kid) {
			return nil, errors.New("each key is <kid>:<base64url of 32 to 64 random bytes>, the kid [A-Za-z0-9._-]{1,64}")
		}
		raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(material, "="))
		if err != nil || len(raw) < 32 || len(raw) > 64 {
			return nil, fmt.Errorf("key '%s' is not the base64url of 32 to 64 bytes", kid)
		}
		for _, k := range out {
			if k.kid == kid {
				return nil, fmt.Errorf("the kid '%s' is given twice", kid)
			}
		}
		out = append(out, signingKey{kid: kid, secret: raw})
	}
	if len(out) > 2 {
		return nil, errors.New("at most two keys: the current one and the previous one")
	}
	return out, nil
}

func validKid(s string) bool {
	if s == "" || len(s) > 64 {
		return false
	}
	for i := range len(s) {
		c := s[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

// randomSigningKey makes the key of a process that was given none.
func randomSigningKey() (signingKey, error) {
	secret := make([]byte, 32)
	if _, err := crand.Read(secret); err != nil {
		return signingKey{}, err
	}
	return signingKey{kid: processKid, secret: secret}, nil
}

// urlSigner signs and verifies the application-route URLs of every memory and folder store of one
// application.
type urlSigner struct {
	keys  []signingKey // the signing key first; never empty
	base  string       // public base URL followed by the path, no trailing slash; "" when no public base URL is known
	clock fw.Clock
}

// signedFields are the fields of a URL beside the store and the method.
type signedFields struct {
	key         string
	exp         int64
	contentType string // "" for a read and a part
	length      string // decimal; "" for a read
	download    string
	uploadID    string
	part        string // decimal; "" unless a part
}

func (g *urlSigner) byKid(kid string) (signingKey, bool) {
	for _, k := range g.keys {
		if k.kid == kid {
			return k, true
		}
	}
	return signingKey{}, false
}

// mac returns the signature of the fields with one key.
func mac(k signingKey, method, store string, f signedFields) []byte {
	m := hmac.New(sha256.New, k.secret)
	for _, field := range []string{
		signedFormat, method, store, f.key, strconv.FormatInt(f.exp, 10), f.contentType, f.length, f.download, f.uploadID, f.part,
	} {
		_, _ = m.Write([]byte(field))
		_, _ = m.Write([]byte{'\n'})
	}
	return m.Sum(nil)
}

// sign returns the URL of the fields for a store, expiring after expires.
func (g *urlSigner) sign(store, method string, f signedFields, expires time.Duration) (SignedURL, error) {
	if g == nil || g.base == "" {
		return SignedURL{}, fmt.Errorf("%w: object store '%s' cannot sign URLs: object-stores.signed-urls.public-base-url is not set, "+
			"and the routes of objectstore/objectroutes must be mounted", ErrUnsupported, store)
	}
	at := g.clock.Now().Add(expires).Truncate(time.Second)
	f.exp = at.Unix()
	k := g.keys[0]
	var b strings.Builder
	b.WriteString(g.base)
	b.WriteByte('/')
	b.WriteString(store)
	b.WriteString("?v=1")
	add := func(name, value string) {
		if value != "" {
			b.WriteByte('&')
			b.WriteString(name)
			b.WriteByte('=')
			b.WriteString(url.QueryEscape(value))
		}
	}
	add("key", f.key)
	add("exp", strconv.FormatInt(f.exp, 10))
	add("ct", f.contentType)
	add("len", f.length)
	add("dl", f.download)
	add("upload", f.uploadID)
	add("part", f.part)
	add("kid", k.kid)
	add("sig", base64.RawURLEncoding.EncodeToString(mac(k, method, store, f)))
	out := SignedURL{Method: method, URL: b.String(), Headers: map[string]string{}, ExpiresAt: at}
	if f.contentType != "" {
		out.Headers["Content-Type"] = f.contentType
	}
	return out, nil
}

func (g *urlSigner) read(store, key string, o ReadURLOptions) (SignedURL, error) {
	return g.sign(store, http.MethodGet, signedFields{key: key, download: o.DownloadAs}, o.Expires)
}

func (g *urlSigner) write(store, key string, o WriteURLOptions) (SignedURL, error) {
	return g.sign(store, http.MethodPut, signedFields{
		key: key, contentType: ContentTypeOrDefault(o.ContentType), length: strconv.FormatInt(o.Size, 10),
	}, o.Expires)
}

func (g *urlSigner) part(store string, up Upload, part int, o PartURLOptions) (SignedURL, error) {
	return g.sign(store, http.MethodPut, signedFields{
		key: up.Key, length: strconv.FormatInt(o.Size, 10), uploadID: up.ID, part: strconv.Itoa(part),
	}, o.Expires)
}

// SignedRequest is what a verified signed URL allows: one read, one write of a whole value, or one
// write of a part ([Stores.VerifySignedRequest]).
type SignedRequest struct {
	// Store is the store the URL was signed for.
	Store Store
	// Method is GET or PUT.
	Method string
	// Key is the value's key.
	Key string
	// ContentType is the content type a whole value must be sent and is stored with; "" for a read
	// and for a part.
	ContentType string
	// Size is the exact body length of a write; 0 for a read.
	Size int64
	// DownloadAs is a read's download name, "" when it has none.
	DownloadAs string
	// Upload is the upload a part belongs to; the zero value unless IsPart.
	Upload Upload
	// Part is the part's number; 0 unless IsPart.
	Part int
	// IsPart says the request writes one part of a multipart upload.
	IsPart bool
}

// signedParams are the query parameters of a signed URL; any other is ignored.
var signedParams = []string{"v", "key", "exp", "ct", "len", "dl", "upload", "part", "kid", "sig"}

// parseDecimal reads a decimal number as the contract writes one: digits only, no leading zero.
func parseDecimal(s string) (int64, bool) {
	if s == "" || len(s) > 18 || (len(s) > 1 && s[0] == '0') {
		return 0, false
	}
	for i := range len(s) {
		if s[i] < '0' || s[i] > '9' {
			return 0, false
		}
	}
	n, err := strconv.ParseInt(s, 10, 64)
	return n, err == nil
}

func refused(why string) error { return fmt.Errorf("%w: %s", ErrSignedURL, why) }

// VerifySignedRequest checks a request to the signed routes (contract section 13.3): method is the
// request's method (HEAD is verified as GET), store the {store} of its path and rawQuery its query
// string. It returns what the URL allows, an error wrapping [ErrSignedURLExpired] for a URL this
// application signed that has expired, and one wrapping [ErrSignedURL] for anything else. The error
// text never contains the signature or a key. The package objectstore/objectroutes calls it.
func (s *Stores) VerifySignedRequest(method, store, rawQuery string) (SignedRequest, error) {
	g := s.signer
	if g == nil {
		return SignedRequest{}, refused("this application signs no URLs")
	}
	if method == http.MethodHead {
		method = http.MethodGet
	}
	if method != http.MethodGet && method != http.MethodPut {
		return SignedRequest{}, refused("the method is not GET or PUT")
	}
	query, err := url.ParseQuery(rawQuery)
	if err != nil {
		return SignedRequest{}, refused("the query string is malformed")
	}
	p := map[string]string{}
	has := map[string]bool{}
	for _, name := range signedParams {
		vs := query[name]
		if len(vs) > 1 {
			return SignedRequest{}, refused("the parameter " + name + " appears twice")
		}
		if len(vs) == 1 {
			p[name], has[name] = vs[0], true
		}
	}
	if p["v"] != "1" {
		return SignedRequest{}, refused("v is not 1")
	}
	exp, expOK := parseDecimal(p["exp"])
	if !has["key"] || !expOK || !has["kid"] || !has["sig"] {
		return SignedRequest{}, refused("key, exp, kid and sig are required")
	}
	out := SignedRequest{Method: method, Key: p["key"], DownloadAs: p["dl"], ContentType: p["ct"]}
	switch {
	case method == http.MethodGet:
		if has["ct"] || has["len"] || has["upload"] || has["part"] {
			return SignedRequest{}, refused("a read URL carries no ct, len, upload or part")
		}
	case has["dl"] || !has["len"]:
		return SignedRequest{}, refused("a write URL carries len and no dl")
	case has["upload"] && has["part"] && !has["ct"]:
		n, ok := parseDecimal(p["part"])
		if !ok || n < 1 || n > MaxParts {
			return SignedRequest{}, refused("part is not a part number")
		}
		out.IsPart, out.Part, out.Upload = true, int(n), Upload{Key: p["key"], ID: p["upload"]}
	case has["ct"] && !has["upload"] && !has["part"]:
	default:
		return SignedRequest{}, refused("a write URL carries either ct, or upload and part")
	}
	if method == http.MethodPut {
		n, ok := parseDecimal(p["len"])
		if !ok || n < 1 {
			return SignedRequest{}, refused("len is not a length of at least 1")
		}
		out.Size = n
	}
	key, known := g.byKid(p["kid"])
	if !known {
		return SignedRequest{}, refused("kid names no signing key of this application")
	}
	sent, err := base64.RawURLEncoding.DecodeString(p["sig"])
	if err != nil {
		return SignedRequest{}, refused("sig is not base64url")
	}
	want := mac(key, method, store, signedFields{
		key: p["key"], exp: exp, contentType: p["ct"], length: p["len"], download: p["dl"], uploadID: p["upload"], part: p["part"],
	})
	if !hmac.Equal(sent, want) {
		return SignedRequest{}, refused("the signature does not match")
	}
	if !g.clock.Now().Before(time.Unix(exp, 0)) {
		return SignedRequest{}, fmt.Errorf("%w (at %s)", ErrSignedURLExpired, time.Unix(exp, 0).UTC().Format(time.RFC3339))
	}
	target, ok := s.byName[store]
	if !ok || !s.routed[store] {
		return SignedRequest{}, refused("the store is not served by the signed routes")
	}
	out.Store = target
	if err := checkSigned(out); err != nil {
		return SignedRequest{}, refused(err.Error())
	}
	return out, nil
}

// checkSigned holds the fields of a verified URL to their own rules again (contract 13.3 step 7).
func checkSigned(r SignedRequest) error {
	if err := CheckKey(r.Key); err != nil {
		return err
	}
	if err := CheckDownloadName(r.DownloadAs); err != nil {
		return err
	}
	if r.IsPart {
		return checkUpload(r.Upload)
	}
	if r.Method == http.MethodPut && r.ContentType == "" {
		return errors.New("ct is empty")
	}
	return CheckContentType(r.ContentType)
}

// SignedPath returns the base path of the signed routes (object-stores.signed-urls.path).
func (s *Stores) SignedPath() string { return s.signedPath }

// MaxSignedBody returns the largest body a signed write may carry: the largest stream limit among
// the stores the signed routes serve, 0 when they serve none.
func (s *Stores) MaxSignedBody() int64 {
	var most int64
	for name := range s.routed {
		st, ok := s.byName[name]
		if !ok || st == nil {
			continue
		}
		inner, _ := unwrapStore(st)
		if l, ok := inner.(routeSigned); ok {
			most = max(most, l.streamLimit())
		}
	}
	return most
}

// routeSigned is a store whose signed URLs are application routes: the memory and folder drivers.
// [Build] gives each the application's signer.
type routeSigned interface {
	bindSigner(g *urlSigner)
	streamLimit() int64
}
