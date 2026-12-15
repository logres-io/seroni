// Package doclinkstest is the test kit of document links (document-links contract section 13): the
// committed rows without any secret, the links in a rendered body, a visit of a link through the
// application's routes in process, and whether an answer is the one answer. It has no back door: a
// test makes links through its use case, as the application does. Expiry is tested by moving the
// injected clock (fwtest.Clock), never by waiting.
package doclinkstest

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"strings"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/doclinks"
)

// Record is a committed row of fw_document_links. There is no secret: none is stored.
type Record struct {
	ID                   string
	Client               string
	Store                string
	Key                  string
	DownloadName         string
	Reference            string
	CreatedAt            time.Time
	ExpiresAt            time.Time
	MaxUses              int // 0: no limit
	Uses                 int
	FirstUsedAt          time.Time
	LastUsedAt           time.Time
	RevokedAt            time.Time // zero: not revoked
	RevokedCorrelationID string
	PrincipalID          string
	CorrelationID        string
}

// Records returns the committed rows, oldest first.
func Records(ctx context.Context, db *database.DB) ([]Record, error) {
	rows, err := db.Pool().Query(ctx, `SELECT id, client_id, store, object_key, coalesce(download_name, ''), reference,
    created_at, expires_at, coalesce(max_uses, 0), uses, first_used_at, last_used_at, revoked_at,
    coalesce(revoked_correlation_id, ''), coalesce(principal_id, ''), correlation_id
FROM fw_document_links ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Record
	for rows.Next() {
		var r Record
		var first, last, revoked *time.Time
		if err := rows.Scan(&r.ID, &r.Client, &r.Store, &r.Key, &r.DownloadName, &r.Reference, &r.CreatedAt, &r.ExpiresAt,
			&r.MaxUses, &r.Uses, &first, &last, &revoked, &r.RevokedCorrelationID, &r.PrincipalID, &r.CorrelationID); err != nil {
			return nil, err
		}
		r.FirstUsedAt, r.LastUsedAt, r.RevokedAt = deref(first), deref(last), deref(revoked)
		out = append(out, r)
	}
	return out, rows.Err()
}

func deref(t *time.Time) time.Time {
	if t == nil {
		return time.Time{}
	}
	return *t
}

var linkPattern = regexp.MustCompile(`https?://[^\s"'<>]*?/dl_[0-9A-HJKMNP-TV-Z]{13}\?k=[A-Za-z0-9_-]{43}`)

// Find returns the document-link URLs in a rendered body, in order: to take the link out of a MAIL
// row that mailtest.Written read.
func Find(text string) []string { return linkPattern.FindAllString(text, -1) }

// Answer is an answer of the document-link route.
type Answer struct {
	Status   int
	Header   http.Header
	Body     []byte
	Location string
}

// Visit sends GET link through h, the application's compiled routes (httpfw.Compile, or the
// server's handler), in process: the framework's middleware and the route's rate limit included.
// Only the link's path and query are sent; its host is not looked at.
func Visit(ctx context.Context, h http.Handler, link string) Answer {
	return send(ctx, h, http.MethodGet, link, nil)
}

// VisitWith is [Visit] with another method or extra headers (Accept-Language, a cookie).
func VisitWith(ctx context.Context, h http.Handler, method, link string, header http.Header) Answer {
	return send(ctx, h, method, link, header)
}

func send(ctx context.Context, h http.Handler, method, link string, header http.Header) Answer {
	target := link
	if u, err := url.Parse(link); err == nil {
		target = u.RequestURI()
	}
	req := httptest.NewRequestWithContext(ctx, method, target, nil)
	for k, vs := range header {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	res := rec.Result()
	body, _ := io.ReadAll(res.Body)
	_ = res.Body.Close()
	return Answer{Status: res.StatusCode, Header: res.Header, Body: body, Location: res.Header.Get("Location")}
}

// perRequest are the headers the framework sets differently on every response, whatever the link:
// the correlation id, traceparent, and the rate limit's budget of the caller. They tell nothing
// about a link.
var perRequest = map[string]bool{
	"X-Correlation-Id": true, "Traceparent": true,
	"Ratelimit-Limit": true, "Ratelimit-Remaining": true, "Ratelimit-Reset": true,
}

// Refused reports whether v is the one answer with the framework's page: 404, the module's headers
// with their values, and the page byte for byte.
func Refused(v Answer) bool { return RefusedWith(v, doclinks.DefaultRefusalPage()) }

// RefusedWith is [Refused] for an application's own page (doclinks.Options.RefusalPage).
func RefusedWith(v Answer, page []byte) bool {
	if v.Status != http.StatusNotFound || !bytes.Equal(v.Body, page) {
		return false
	}
	for k, want := range doclinks.RefusalHeaders() {
		if got := v.Header.Values(k); len(got) != 1 || got[0] != want {
			return false
		}
	}
	return v.Location == ""
}

// Alike reports whether two answers cannot be told apart: the status, every header but the
// framework's per-request ones (the correlation id, traceparent and the RateLimit-* budget), and
// the body, byte for byte.
func Alike(a, b Answer) bool {
	if a.Status != b.Status || !bytes.Equal(a.Body, b.Body) {
		return false
	}
	return sameHeaders(a.Header, b.Header) && sameHeaders(b.Header, a.Header)
}

func sameHeaders(a, b http.Header) bool {
	for k, va := range a {
		if perRequest[http.CanonicalHeaderKey(k)] {
			continue
		}
		if strings.Join(va, "\x00") != strings.Join(b.Values(k), "\x00") {
			return false
		}
	}
	return true
}
