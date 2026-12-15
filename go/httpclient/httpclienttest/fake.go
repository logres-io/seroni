// Package httpclienttest provides an in-memory outbound HTTP fake for testing services built on
// [httpclient.Engine] without binding TCP sockets or touching the live network.
//
// Stray requests are refused by default: any request that does not match a stub returns a
// transport error so tests never silently hit external hosts.
package httpclienttest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/httpclient"
)

// ErrStrayRequest is returned when a request does not match any registered stub and unmatched
// requests are not allowed.
var ErrStrayRequest = errors.New("httpclienttest: unexpected outbound HTTP request")

// ErrConnectionFailed simulates a transport-level connection failure (triggers retries and circuit
// breaker failure counting).
var ErrConnectionFailed = errors.New("httpclienttest: simulated connection failure")

// RecordedRequest is one outbound HTTP attempt observed by [Fake].
type RecordedRequest struct {
	Method  string
	URL     string
	Path    string
	Query   url.Values
	Headers http.Header
	Body    []byte
}

// Header returns the first value of the named header (case-insensitive), or "".
func (r RecordedRequest) Header(name string) string { return r.Headers.Get(name) }

// Answer describes the simulated response or transport failure for a matched request.
type Answer struct {
	Status  int
	Headers http.Header
	Body    []byte
	Err     error
}

// StatusAnswer returns an Answer with status and an empty body.
func StatusAnswer(status int) Answer { return Answer{Status: status} }

// TextAnswer returns an Answer with status, text/plain content type, and body.
func TextAnswer(status int, body string) Answer {
	h := make(http.Header)
	h.Set("Content-Type", "text/plain; charset=utf-8")
	return Answer{Status: status, Headers: h, Body: []byte(body)}
}

// JSONAnswer marshals v as JSON and returns an Answer with status and application/json content type.
func JSONAnswer(status int, v any) Answer {
	b, err := json.Marshal(v)
	if err != nil {
		panic(fmt.Sprintf("httpclienttest.JSONAnswer: %v", err))
	}
	h := make(http.Header)
	h.Set("Content-Type", "application/json")
	return Answer{Status: status, Headers: h, Body: b}
}

// FailConnection returns an Answer that simulates a failed TCP connection.
func FailConnection() Answer { return Answer{Err: ErrConnectionFailed} }

// Handler produces an [Answer] dynamically from the incoming [RecordedRequest].
type Handler func(RecordedRequest) Answer

type stub struct {
	method  string
	pattern string
	handle  Handler
}

// Fake implements [http.RoundTripper] for in-memory outbound HTTP testing.
// It is safe for concurrent use and prevents stray requests by default.
type Fake struct {
	mu             sync.Mutex
	stubs          []stub
	recorded       []RecordedRequest
	allowUnmatched bool
	unmatchedCode  int
}

// New creates a Fake that refuses any unmatched outbound request ([ErrStrayRequest]).
func New() *Fake { return &Fake{} }

// AllowUnmatched lets unmatched requests succeed with status instead of returning [ErrStrayRequest].
func (f *Fake) AllowUnmatched(status int) *Fake {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.allowUnmatched = true
	f.unmatchedCode = status
	return f
}

// PreventStrayRequests ensures unmatched requests fail with [ErrStrayRequest] (the default).
func (f *Fake) PreventStrayRequests() *Fake {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.allowUnmatched = false
	return f
}

// On registers a dynamic handler for method (or "*" for any method) and URL/path pattern (supports
// '*' wildcards). Stubs are matched in registration order.
func (f *Fake) On(method, pattern string, handler Handler) *Fake {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.stubs = append(f.stubs, stub{method: strings.ToUpper(method), pattern: pattern, handle: handler})
	return f
}

// OnStatus stubs method + pattern with an empty response of status.
func (f *Fake) OnStatus(method, pattern string, status int) *Fake {
	return f.On(method, pattern, func(RecordedRequest) Answer { return StatusAnswer(status) })
}

// OnText stubs method + pattern with a text/plain response.
func (f *Fake) OnText(method, pattern string, status int, body string) *Fake {
	ans := TextAnswer(status, body)
	return f.On(method, pattern, func(RecordedRequest) Answer { return ans })
}

// OnJSON stubs method + pattern with a JSON response.
func (f *Fake) OnJSON(method, pattern string, status int, v any) *Fake {
	ans := JSONAnswer(status, v)
	return f.On(method, pattern, func(RecordedRequest) Answer { return ans })
}

// OnSequence serves answers in order on successive matching requests (useful for testing retries
// and circuit breakers). Once exhausted, subsequent requests return the last answer when
// repeatLast is true, or fail with [ErrStrayRequest] otherwise.
func (f *Fake) OnSequence(method, pattern string, answers ...Answer) *Fake {
	var mu sync.Mutex
	idx := 0
	return f.On(method, pattern, func(r RecordedRequest) Answer {
		mu.Lock()
		defer mu.Unlock()
		if idx >= len(answers) {
			return Answer{Err: fmt.Errorf("%w: sequence exhausted for %s %s", ErrStrayRequest, r.Method, r.URL)}
		}
		ans := answers[idx]
		idx++
		return ans
	})
}

// Engine returns an [*httpclient.Engine] wired to this Fake with instant retry sleeps.
func (f *Fake) Engine(t testing.TB, opts ...httpclient.EngineOption) *httpclient.Engine {
	t.Helper()
	all := make([]httpclient.EngineOption, 0, len(opts)+2)
	all = append(all,
		httpclient.WithTransport(f),
		httpclient.WithSleep(func(ctx context.Context, _ time.Duration) error { return ctx.Err() }),
	)
	all = append(all, opts...)
	eng, err := httpclient.NewEngine(all...)
	if err != nil {
		t.Fatalf("httpclienttest.Engine: %v", err)
	}
	t.Cleanup(eng.Close)
	return eng
}

// RoundTrip implements [http.RoundTripper].
func (f *Fake) RoundTrip(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		var err error
		body, err = io.ReadAll(req.Body)
		_ = req.Body.Close()
		if err != nil {
			return nil, err
		}
	}
	rec := RecordedRequest{
		Method:  req.Method,
		URL:     req.URL.String(),
		Path:    req.URL.Path,
		Query:   req.URL.Query(),
		Headers: req.Header.Clone(),
		Body:    body,
	}

	f.mu.Lock()
	f.recorded = append(f.recorded, rec)
	var matched Handler
	for _, s := range f.stubs {
		if (s.method == "*" || s.method == rec.Method) && matchPattern(s.pattern, req.URL) {
			matched = s.handle
			break
		}
	}
	allowUnmatched := f.allowUnmatched
	unmatchedCode := f.unmatchedCode
	f.mu.Unlock()

	var ans Answer
	switch {
	case matched != nil:
		ans = matched(rec)
	case allowUnmatched:
		ans = StatusAnswer(unmatchedCode)
	default:
		return nil, fmt.Errorf("%w: %s %s", ErrStrayRequest, rec.Method, rec.URL)
	}
	if ans.Err != nil {
		return nil, ans.Err
	}
	status := ans.Status
	if status == 0 {
		status = http.StatusOK
	}
	hdr := make(http.Header)
	for k, vals := range ans.Headers {
		hdr[k] = append([]string(nil), vals...)
	}
	return &http.Response{
		StatusCode:    status,
		Status:        fmt.Sprintf("%d %s", status, http.StatusText(status)),
		Proto:         "HTTP/1.1",
		ProtoMajor:    1,
		ProtoMinor:    1,
		Header:        hdr,
		Body:          io.NopCloser(bytes.NewReader(ans.Body)),
		ContentLength: int64(len(ans.Body)),
		Request:       req,
	}, nil
}

// Recorded returns a copy of every outbound attempt observed so far.
func (f *Fake) Recorded() []RecordedRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]RecordedRequest, len(f.recorded))
	copy(out, f.recorded)
	return out
}

// AssertSent fails the test unless at least one recorded request satisfies pred.
func (f *Fake) AssertSent(t testing.TB, pred func(RecordedRequest) bool) {
	t.Helper()
	rec := f.Recorded()
	if slices.ContainsFunc(rec, pred) {
		return
	}
	t.Fatalf("httpclienttest: no recorded request matched predicate (recorded %d)", len(rec))
}

// AssertNotSent fails the test if any recorded request satisfies pred.
func (f *Fake) AssertNotSent(t testing.TB, pred func(RecordedRequest) bool) {
	t.Helper()
	for _, r := range f.Recorded() {
		if pred(r) {
			t.Fatalf("httpclienttest: unexpected request matched predicate: %s %s", r.Method, r.URL)
		}
	}
}

// AssertSentCount fails the test unless exactly n requests were recorded.
func (f *Fake) AssertSentCount(t testing.TB, n int) {
	t.Helper()
	if got := len(f.Recorded()); got != n {
		t.Fatalf("httpclienttest: expected %d recorded requests, got %d", n, got)
	}
}

// AssertNothingSent fails the test if any outbound request was recorded.
func (f *Fake) AssertNothingSent(t testing.TB) {
	t.Helper()
	f.AssertSentCount(t, 0)
}

func matchPattern(pattern string, u *url.URL) bool {
	if pattern == "*" {
		return true
	}
	full := u.String()
	hostPath := u.Host + u.Path
	if strings.HasPrefix(pattern, "/") {
		return wildcardMatch(pattern, u.Path)
	}
	return wildcardMatch(pattern, full) || wildcardMatch(pattern, hostPath)
}

func wildcardMatch(pattern, s string) bool {
	parts := strings.Split(pattern, "*")
	if len(parts) == 1 {
		return s == pattern
	}
	if !strings.HasPrefix(s, parts[0]) {
		return false
	}
	s = s[len(parts[0]):]
	for _, part := range parts[1 : len(parts)-1] {
		idx := strings.Index(s, part)
		if idx < 0 {
			return false
		}
		s = s[idx+len(part):]
	}
	return strings.HasSuffix(s, parts[len(parts)-1])
}
