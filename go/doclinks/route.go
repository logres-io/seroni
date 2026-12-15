package doclinks

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/trace"
)

// The outcomes and reasons of a request (contract section 11): the label values of
// fw_document_links_requests_total and the span attributes. Never in the answer.
const (
	OutcomeRedirected = "redirected"
	OutcomeRefused    = "refused"
	OutcomeFailed     = "failed"

	RefusedMalformed = "malformed"
	RefusedUnknown   = "unknown" // no row, or a wrong secret
	RefusedExpired   = "expired"
	RefusedUsedUp    = "used_up"
	RefusedRevoked   = "revoked"
	RefusedNotServed = "not_served"
	RefusedMissing   = "missing"
	RefusedRaced     = "raced"
)

// The headers of the answers (contract section 5.2).
const (
	cacheControl   = "private, no-store"
	referrerPolicy = "no-referrer"
	robotsTag      = "noindex, nofollow"
	refusalCSP     = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
	refusalType    = "text/html; charset=utf-8"
)

// RefusalHeaders are the headers of the one answer, beside those the framework sets on every
// response (the correlation id, traceparent, X-Content-Type-Options) and Content-Length.
func RefusalHeaders() map[string]string {
	return map[string]string{
		"Cache-Control":           cacheControl,
		"Referrer-Policy":         referrerPolicy,
		"X-Robots-Tag":            robotsTag,
		"X-Content-Type-Options":  "nosniff",
		"Content-Type":            refusalType,
		"Content-Security-Policy": refusalCSP,
	}
}

const defaultRefusalPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>This link is not valid</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#222}</style>
</head>
<body>
<h1>This link is not valid</h1>
<p>The link is not valid or has expired. The sender can send you a new one.</p>
</body>
</html>
`

// DefaultRefusalPage is the framework's page of the one answer: short HTML, no script, no external
// resource, nothing about the link.
func DefaultRefusalPage() []byte { return []byte(defaultRefusalPage) }

// methods are every method the router knows: all but GET are answered 405 with Allow: GET, before
// the rate limit and without reading anything.
var methods = []string{http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions}

func (l *Links) buildRoutes(path string) *httpfw.Routes {
	rt := httpfw.NewRoutes(ModuleID)
	for _, m := range methods {
		rt.Handle(m+" "+path+"/{id}", l.serve)
	}
	return rt
}

// serve is step 1 (contract section 5.1): GET only. The rest runs behind the rate limit.
func (l *Links) serve(w http.ResponseWriter, r *http.Request) error {
	h := w.Header()
	h.Set("Cache-Control", cacheControl)
	h.Set("Referrer-Policy", referrerPolicy)
	if r.Method != http.MethodGet {
		h.Set("Allow", http.MethodGet)
		return httpfw.NewError(http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED", "method not allowed for this path")
	}
	return l.open(w, r)
}

// found is the row a request reads.
type found struct {
	client    string
	hash      []byte
	store     string
	key       string
	download  *string
	expiresAt time.Time
	maxUses   *int32
	uses      int32
	revokedAt *time.Time
}

// fixedHash is what a secret is compared with when there is no row, so that "no row" and "wrong
// secret" cost the same.
var fixedHash = sha256.Sum256([]byte("fw document links: no such link"))

const readSQL = `SELECT client_id, token_hash, store, object_key, download_name, expires_at, max_uses, uses, revoked_at
FROM fw_document_links WHERE id = $1`

// countSQL counts a use, checking again everything the route decided from the row.
const countSQL = `UPDATE fw_document_links
SET uses = uses + 1, first_used_at = COALESCE(first_used_at, $3), last_used_at = $3
WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL AND expires_at > $3 AND (max_uses IS NULL OR uses < max_uses)
RETURNING uses`

// serveLink is steps 3 to 9 (contract section 5.1), after the method check and the rate limit.
func (l *Links) serveLink(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	id := r.PathValue("id")
	idOK := validID(id)
	secret, secretOK := parseSecret(r.URL.RawQuery)
	if !idOK {
		id = ""
	} else {
		trace.SpanFromContext(ctx).SetAttr(trace.String("fw.document_link.id", id))
	}
	if !idOK || !secretOK {
		return l.refuse(ctx, w, r, RefusedMalformed, id)
	}
	var f found
	err := l.db.Pool().QueryRow(ctx, readSQL, id).Scan(&f.client, &f.hash, &f.store, &f.key, &f.download, &f.expiresAt, &f.maxUses, &f.uses, &f.revokedAt)
	exists := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return l.fail(ctx, id, "read", err)
	}
	given := sha256.Sum256(secret)
	want := fixedHash[:]
	if exists && len(f.hash) == sha256.Size {
		want = f.hash
	}
	same := subtle.ConstantTimeCompare(given[:], want) == 1
	now := l.clock.Now()
	switch {
	case !exists || !same:
		return l.refuse(ctx, w, r, RefusedUnknown, id)
	case f.revokedAt != nil:
		return l.refuse(ctx, w, r, RefusedRevoked, id)
	case !f.expiresAt.After(now):
		return l.refuse(ctx, w, r, RefusedExpired, id)
	case f.maxUses != nil && f.uses >= *f.maxUses:
		return l.refuse(ctx, w, r, RefusedUsedUp, id)
	}
	if l.gate != nil {
		client, err := fw.ParseClientID(f.client)
		if err != nil {
			return l.refuse(ctx, w, r, RefusedNotServed, id)
		}
		active, err := l.gate.OnlyActive(ctx, []fw.ClientID{client})
		if err != nil {
			return l.fail(ctx, id, "client gate", err)
		}
		if len(active) == 0 {
			return l.refuse(ctx, w, r, RefusedNotServed, id)
		}
	}
	store, err := l.stores.Get(f.store)
	if err != nil {
		l.log.WarnContext(ctx, "a document link names an object store this application does not have", slog.String("link_id", id), slog.String("store", f.store))
		return l.refuse(ctx, w, r, RefusedMissing, id)
	}
	there, err := present(ctx, store, f.key)
	if err != nil {
		return l.fail(ctx, id, "look-up", storeFailure(err))
	}
	if !there {
		return l.refuse(ctx, w, r, RefusedMissing, id)
	}
	opts := objectstore.ReadURLOptions{Expires: RedirectExpiry}
	if f.download != nil {
		opts.DownloadAs = *f.download
	}
	signed, err := objectstore.ReadURL(ctx, store, f.key, opts)
	if err != nil {
		return l.fail(ctx, id, "sign", storeFailure(err))
	}
	var uses int32
	err = l.db.Pool().QueryRow(ctx, countSQL, id, given[:], now).Scan(&uses)
	if errors.Is(err, pgx.ErrNoRows) {
		return l.refuse(ctx, w, r, RefusedRaced, id)
	}
	if err != nil {
		return l.fail(ctx, id, "count", err)
	}
	l.requests.With(OutcomeRedirected, "").Inc()
	trace.SpanFromContext(ctx).SetAttr(trace.String("fw.document_link.outcome", OutcomeRedirected))
	l.log.InfoContext(ctx, "document link used", slog.String("link_id", id), slog.String("client", f.client), slog.Int64("uses", int64(uses)))
	h := w.Header()
	h.Set("Location", signed.URL)
	h.Set("X-Robots-Tag", robotsTag)
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusSeeOther)
	return nil
}

// present reports whether a value is stored under key: a listing of one entry, or, for a store
// that cannot list, opening it.
func present(ctx context.Context, store objectstore.Store, key string) (bool, error) {
	page, err := objectstore.List(ctx, store, objectstore.ListOptions{Prefix: key, Limit: 1})
	if err == nil {
		return len(page.Entries) > 0 && page.Entries[0].Key == key, nil
	}
	if !errors.Is(err, objectstore.ErrUnsupported) {
		return false, err
	}
	s, ok, err := objectstore.Open(ctx, store, key)
	if err != nil || !ok {
		return false, err
	}
	_ = s.Body.Close()
	return true, nil
}

// storeFailure keeps an object store's error text out of the answer, the log and the span: it
// names the key. What is kept is the kind of failure.
func storeFailure(err error) error {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return errors.New("an object store failure (its text is withheld: it names the key)")
}

// refuse writes the one answer (contract section 5.3) and records why on the server only.
func (l *Links) refuse(ctx context.Context, w http.ResponseWriter, r *http.Request, reason, id string) error {
	l.requests.With(OutcomeRefused, reason).Inc()
	span := trace.SpanFromContext(ctx)
	span.SetAttr(trace.String("fw.document_link.outcome", OutcomeRefused), trace.String("fw.document_link.reason", reason))
	attrs := []any{slog.String("reason", reason)}
	if id != "" {
		attrs = append(attrs, slog.String("link_id", id))
	}
	l.log.DebugContext(ctx, "document link refused", attrs...)
	var page []byte
	if l.page != nil {
		page = l.page(language(r.Header.Get("Accept-Language")))
	}
	if len(page) == 0 {
		page = DefaultRefusalPage()
	}
	h := w.Header()
	for k, v := range RefusalHeaders() {
		h.Set(k, v)
	}
	h.Set("Content-Length", strconv.Itoa(len(page)))
	w.WriteHeader(http.StatusNotFound)
	_, err := w.Write(page)
	return err
}

// unavailableError is a failure of the database or the store: 503 UNAVAILABLE with Retry-After,
// logged at WARN by the framework with fixed safe text (never raw database/network messages), while
// keeping the cause unwrapped for trace.Span.Fail(err) scrubbing and error.type classification.
type unavailableError struct {
	text  string
	cause error
}

func (e unavailableError) Error() string                    { return e.text }
func (e unavailableError) Unwrap() error                    { return e.cause }
func (unavailableError) Unavailable() (time.Duration, bool) { return time.Second, true }
func (l *Links) fail(ctx context.Context, id, step string, err error) error {
	l.requests.With(OutcomeFailed, "").Inc()
	trace.SpanFromContext(ctx).SetAttr(trace.String("fw.document_link.outcome", OutcomeFailed))
	return unavailableError{text: "doclinks: link " + id + ": the " + step + " failed, no use was spent", cause: err}
}

// language is the first tag of an Accept-Language header, lower case: "" when there is none or it
// is not a language tag.
func language(header string) string {
	tag, _, _ := strings.Cut(header, ",")
	tag, _, _ = strings.Cut(tag, ";")
	tag = strings.ToLower(strings.TrimSpace(tag))
	if tag == "" || tag == "*" || len(tag) > 35 {
		return ""
	}
	for i := range len(tag) {
		c := tag[i]
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' {
			return ""
		}
	}
	return tag
}
