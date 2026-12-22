package fwtest

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

type testContextKey struct{}

type testContextResolver struct{}

func (testContextResolver) Resolve(r *http.Request) (fw.Context, error) {
	cx, ok := r.Context().Value(testContextKey{}).(fw.Context)
	if !ok || cx.IsZero() {
		return fw.Context{}, httpfw.NewError(http.StatusUnauthorized, "UNAUTHENTICATED", "authentication is required")
	}
	return cx, nil
}

// ContextResolver returns an [httpfw.ContextResolver] that reads the [fw.Context] attached by
// [Client.As] on in-memory test requests, answering 401 UNAUTHENTICATED when none was attached.
func ContextResolver() httpfw.ContextResolver { return testContextResolver{} }

// Client calls an [http.Handler] (such as an [*httpfw.Dispatcher] or [*httpfw.Server.Handler])
// directly in memory over [httptest.ResponseRecorder] without binding TCP ports. Each Client
// maintains its own cookie jar and default headers.
type Client struct {
	t       testing.TB
	handler http.Handler
	headers http.Header
	cookies map[string]*http.Cookie
	cx      fw.Context
	hasCx   bool
}

// NewClient returns an in-memory HTTP test client targeting handler.
func NewClient(t testing.TB, handler http.Handler) *Client {
	t.Helper()
	return &Client{
		t:       t,
		handler: handler,
		headers: http.Header{},
		cookies: map[string]*http.Cookie{},
	}
}

// RequestOption customizes a single request sent through [Client].
type RequestOption func(*http.Request)

// Header adds or sets a header on a single request.
func Header(name, value string) RequestOption {
	return func(r *http.Request) { r.Header.Set(name, value) }
}

func (c *Client) clone() *Client {
	return &Client{
		t:       c.t,
		handler: c.handler,
		headers: c.headers.Clone(),
		cookies: map[string]*http.Cookie{},
		cx:      c.cx,
		hasCx:   c.hasCx,
	}
}

// As returns a derived Client (with its own cookie jar) whose requests carry cx for
// [ContextResolver].
func (c *Client) As(cx fw.Context) *Client {
	next := c.clone()
	next.cx = cx
	next.hasCx = !cx.IsZero()
	return next
}

// WithHeader returns a derived Client (with its own cookie jar) that sends name: value on every
// request.
func (c *Client) WithHeader(name, value string) *Client {
	next := c.clone()
	next.headers.Set(name, value)
	return next
}

// WithBearer returns a derived Client (with its own cookie jar) sending Authorization: Bearer token.
func (c *Client) WithBearer(token string) *Client {
	return c.WithHeader("Authorization", "Bearer "+token)
}

// WithOrigin returns a derived Client (with its own cookie jar) sending Origin: origin.
func (c *Client) WithOrigin(origin string) *Client {
	return c.WithHeader("Origin", origin)
}

// SameOrigin returns a derived Client (with its own cookie jar) sending Sec-Fetch-Site: same-origin,
// satisfying CSRF checks on session-cookie writes.
func (c *Client) SameOrigin() *Client {
	return c.WithHeader("Sec-Fetch-Site", "same-origin")
}

// Cookies returns the cookies currently held by c's jar, sorted by name.
func (c *Client) Cookies() []*http.Cookie {
	names := slices.Sorted(maps.Keys(c.cookies))
	out := make([]*http.Cookie, 0, len(names))
	for _, n := range names {
		out = append(out, c.cookies[n])
	}
	return out
}

// Cookie returns the named cookie from c's jar.
func (c *Client) Cookie(name string) (*http.Cookie, bool) {
	ck, ok := c.cookies[name]
	return ck, ok
}

// ClearCookies empties c's cookie jar.
func (c *Client) ClearCookies() { clear(c.cookies) }

// Get sends a GET request to path.
func (c *Client) Get(path string, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.send(http.MethodGet, path, nil, opts...)
}

// Delete sends a DELETE request to path.
func (c *Client) Delete(path string, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.send(http.MethodDelete, path, nil, opts...)
}

// Post sends a POST request to path. When body is non-nil it is marshalled as JSON (or sent as
// application/x-www-form-urlencoded when body is [url.Values], or raw bytes when []byte).
func (c *Client) Post(path string, body any, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.send(http.MethodPost, path, body, opts...)
}

// Put sends a PUT request to path with body marshalled as JSON when non-nil.
func (c *Client) Put(path string, body any, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.send(http.MethodPut, path, body, opts...)
}

// Patch sends a PATCH request to path with body marshalled as JSON when non-nil.
func (c *Client) Patch(path string, body any, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.send(http.MethodPatch, path, body, opts...)
}

// PostForm sends a POST request with application/x-www-form-urlencoded form data.
func (c *Client) PostForm(path string, values url.Values, opts ...RequestOption) *Response {
	c.t.Helper()
	return c.send(http.MethodPost, path, values, opts...)
}

func (c *Client) send(method, path string, body any, opts ...RequestOption) *Response {
	c.t.Helper()
	var (
		reader      io.Reader
		contentType string
	)
	switch v := body.(type) {
	case nil:
	case []byte:
		reader = bytes.NewReader(v)
		contentType = "application/json"
	case url.Values:
		reader = strings.NewReader(v.Encode())
		contentType = "application/x-www-form-urlencoded"
	default:
		raw, err := json.Marshal(v)
		if err != nil {
			c.t.Fatalf("fwtest.Client: marshal request body for %s %s: %v", method, path, err)
		}
		reader = bytes.NewReader(raw)
		contentType = "application/json"
	}
	req := httptest.NewRequestWithContext(c.t.Context(), method, path, reader)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	for k, vals := range c.headers {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	for _, opt := range opts {
		if opt != nil {
			opt(req)
		}
	}
	return c.Do(req)
}

// Do executes req against c's handler, attaching c's cookies and [Client.As] context and updating
// c's cookie jar from the response's Set-Cookie headers.
func (c *Client) Do(req *http.Request) *Response {
	c.t.Helper()
	if c.hasCx {
		req = req.WithContext(context.WithValue(req.Context(), testContextKey{}, c.cx))
	}
	for _, ck := range c.Cookies() {
		req.AddCookie(ck)
	}
	rec := httptest.NewRecorder()
	cutOff := serve(c.handler, rec, req)
	res := rec.Result()
	defer res.Body.Close()
	for _, ck := range res.Cookies() {
		if ck.MaxAge < 0 {
			delete(c.cookies, ck.Name)
		} else {
			c.cookies[ck.Name] = ck
		}
	}
	return &Response{
		t:      c.t,
		method: req.Method,
		path:   req.URL.RequestURI(),
		status: rec.Code,
		header: rec.Header().Clone(),
		body:   slices.Clone(rec.Body.Bytes()),
		cutOff: cutOff,
	}
}

// serve runs the handler as a server does: http.ErrAbortHandler ends the response where it is.
func serve(h http.Handler, w http.ResponseWriter, r *http.Request) (cutOff bool) {
	defer func() {
		if p := recover(); p != nil {
			if p != http.ErrAbortHandler { //nolint:errorlint // the value itself is the signal
				panic(p)
			}
			cutOff = true
		}
	}()
	h.ServeHTTP(w, r)
	return false
}

// Response is the recorded outcome of one [Client] request, with fluent test assertions.
type Response struct {
	t      testing.TB
	method string
	path   string
	status int
	header http.Header
	body   []byte
	cutOff bool
}

// CutOff reports whether the handler failed after its response had begun, so that a server would
// have closed the connection part-way: Status and Body are what had been written by then.
func (r *Response) CutOff() bool { return r.cutOff }

// Status returns the HTTP status code.
func (r *Response) Status() int { return r.status }

// Header returns the response headers.
func (r *Response) Header() http.Header { return r.header }

// Body returns the raw response body bytes.
func (r *Response) Body() []byte { return r.body }

// Text returns the response body as a string.
func (r *Response) Text() string { return string(r.body) }

// AssertStatus fails the test unless the response status equals want and the response is whole
// (see [Response.CutOff]).
func (r *Response) AssertStatus(want int) *Response {
	r.t.Helper()
	if r.cutOff {
		r.t.Fatalf("%s %s: the handler failed after the response began (status %d); a client sees a broken transfer\nbody so far: %s",
			r.method, r.path, r.status, string(r.body))
	}
	if r.status != want {
		r.t.Fatalf("%s %s: status = %d, want %d\nbody: %s", r.method, r.path, r.status, want, string(r.body))
	}
	return r
}

// AssertOK fails unless the status is 200 OK.
func (r *Response) AssertOK() *Response {
	r.t.Helper()
	return r.AssertStatus(http.StatusOK)
}

// AssertCreated fails unless the status is 201 Created.
func (r *Response) AssertCreated() *Response {
	r.t.Helper()
	return r.AssertStatus(http.StatusCreated)
}

// AssertNoContent fails unless the status is 204 No Content.
func (r *Response) AssertNoContent() *Response {
	r.t.Helper()
	return r.AssertStatus(http.StatusNoContent)
}

type errorEnvelope struct {
	Error   string            `json:"error"`
	Message string            `json:"message"`
	Details map[string]string `json:"details"`
}

// AssertError fails unless the response has status wantStatus and a JSON error envelope whose
// "error" code equals wantCode.
func (r *Response) AssertError(wantStatus int, wantCode string) *Response {
	r.t.Helper()
	r.AssertStatus(wantStatus)
	var env errorEnvelope
	if err := json.Unmarshal(r.body, &env); err != nil {
		r.t.Fatalf("%s %s: decode error envelope: %v\nbody: %s", r.method, r.path, err, string(r.body))
	}
	if env.Error != wantCode {
		r.t.Fatalf("%s %s: error code = %q, want %q\nbody: %s", r.method, r.path, env.Error, wantCode, string(r.body))
	}
	return r
}

// AssertValidationError fails unless the response is 400 VALIDATION and every named field appears
// in the envelope's "details" map.
func (r *Response) AssertValidationError(wantFields ...string) *Response {
	r.t.Helper()
	r.AssertStatus(http.StatusBadRequest)
	var env errorEnvelope
	if err := json.Unmarshal(r.body, &env); err != nil {
		r.t.Fatalf("%s %s: decode validation envelope: %v\nbody: %s", r.method, r.path, err, string(r.body))
	}
	if env.Error != "VALIDATION" {
		r.t.Fatalf("%s %s: error code = %q, want VALIDATION\nbody: %s", r.method, r.path, env.Error, string(r.body))
	}
	for _, f := range wantFields {
		if _, ok := env.Details[f]; !ok {
			r.t.Fatalf("%s %s: validation details %v missing field %q", r.method, r.path, env.Details, f)
		}
	}
	return r
}

// Decode unmarshals the JSON response body into dst, failing the test on error.
func (r *Response) Decode(dst any) *Response {
	r.t.Helper()
	if err := json.Unmarshal(r.body, dst); err != nil {
		r.t.Fatalf("%s %s: decode JSON into %T: %v\nbody: %s", r.method, r.path, dst, err, string(r.body))
	}
	return r
}

// DecodeJSON unmarshals r's JSON response body into a T and returns it, failing the test on error.
func DecodeJSON[T any](r *Response) T {
	r.t.Helper()
	var out T
	r.Decode(&out)
	return out
}
