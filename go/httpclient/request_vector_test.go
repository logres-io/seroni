package httpclient

import (
	"context"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"seroni.logres.io/go/internal/conformance"
)

// TestRequestVectors runs conformance/httpclient/requests.json against a real server: the bytes
// other languages must put on the wire.
func TestRequestVectors(t *testing.T) {
	var v struct {
		UserAgent string `json:"userAgent"`
		Targets   []struct {
			Name   string            `json:"name"`
			Base   string            `json:"base"`
			Path   string            `json:"path"`
			Params map[string]string `json:"params"`
			Query  [][2]string       `json:"query"`
			Target string            `json:"target"`
		} `json:"targets"`
		RefusedPaths []struct {
			Path   string            `json:"path"`
			Params map[string]string `json:"params"`
		} `json:"refusedPaths"`
		Forms []struct {
			Name  string      `json:"name"`
			Pairs [][2]string `json:"pairs"`
			Body  string      `json:"body"`
		} `json:"forms"`
		Grants []struct {
			Name              string `json:"name"`
			Method            string `json:"method"`
			ClientID          string `json:"clientId"`
			ClientSecret      string `json:"clientSecret"`
			Scope             string `json:"scope"`
			Audience          string `json:"audience"`
			Body              string `json:"body"`
			AuthorizationPair string `json:"authorizationPair"`
		} `json:"grants"`
		IdempotencyKeys []struct {
			Key      string `json:"key"`
			Accepted bool   `json:"accepted"`
		} `json:"idempotencyKeys"`
		RetryAfter struct {
			Now   time.Time `json:"now"`
			Cases []struct {
				Value string `json:"value"`
				Ms    *int64 `json:"ms"`
			} `json:"cases"`
		} `json:"retryAfter"`
	}
	conformance.ReadJSON(t, "httpclient/requests.json", &v)

	var got struct{ uri, body, agent, auth string }
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/token" {
			b, _ := io.ReadAll(r.Body)
			got.body, got.auth = string(b), r.Header.Get("Authorization")
			_, _ = io.WriteString(w, `{"access_token":"t"}`)
			return
		}
		got.uri, got.agent = r.RequestURI, r.Header.Get("User-Agent")
		if b, _ := io.ReadAll(r.Body); len(b) > 0 {
			got.body = string(b)
		}
	}))
	defer srv.Close()
	e, err := NewEngine()
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	service := func(base string, opts ...ServiceOption) *Service {
		t.Helper()
		u, err := url.Parse(srv.URL + base)
		if err != nil {
			t.Fatal(err)
		}
		s, err := e.Service("vectors", u, opts...)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}

	for _, c := range v.Targets {
		r := service(c.Base).Get(c.Path)
		for k, val := range c.Params {
			r.PathParam(k, val)
		}
		for _, q := range c.Query {
			r.Query(q[0], q[1])
		}
		if _, err := r.Send(t.Context()); err != nil {
			t.Errorf("%s: %v", c.Name, err)
			continue
		}
		if got.uri != c.Target || got.agent != v.UserAgent {
			t.Errorf("%s: sent %s as %s, want %s", c.Name, got.uri, got.agent, c.Target)
		}
	}
	for _, c := range v.RefusedPaths {
		r := service("").Get(c.Path)
		for k, val := range c.Params {
			r.PathParam(k, val)
		}
		if _, err := r.Send(t.Context()); err == nil {
			t.Errorf("%s %v was accepted", c.Path, c.Params)
		}
	}
	for _, c := range v.Forms {
		var pairs []string
		for _, p := range c.Pairs {
			pairs = append(pairs, p[0], p[1])
		}
		if _, err := service("").Post("/form").Form(pairs...).Send(t.Context()); err != nil || got.body != c.Body {
			t.Errorf("%s: %s %v", c.Name, got.body, err)
		}
	}
	for _, c := range v.Grants {
		tokenURL, err := url.Parse(srv.URL + "/token")
		if err != nil {
			t.Fatal(err)
		}
		opts := []ClientCredentialsOption{}
		if c.Method == "basic" {
			opts = append(opts, Method(GrantBasic))
		}
		if c.Scope != "" {
			opts = append(opts, Scope(c.Scope))
		}
		if c.Audience != "" {
			opts = append(opts, Audience(c.Audience))
		}
		cc, err := NewClientCredentials(tokenURL, c.ClientID, func(context.Context) (string, error) { return c.ClientSecret, nil }, opts...)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service("", WithAuth(OAuthClientCredentials(cc))).Get("/x").Send(t.Context()); err != nil {
			t.Fatal(err)
		}
		want := ""
		if c.AuthorizationPair != "" {
			want = "Basic " + base64.StdEncoding.EncodeToString([]byte(c.AuthorizationPair))
		}
		if got.body != c.Body || got.auth != want {
			t.Errorf("%s: body %s, authorization %s", c.Name, got.body, got.auth)
		}
	}
	for _, c := range v.IdempotencyKeys {
		if _, err := service("").Post("/x").IdempotencyKey(c.Key).Send(t.Context()); (err == nil) != c.Accepted {
			t.Errorf("idempotency key %.20q: %v", c.Key, err)
		}
	}
	for _, c := range v.RetryAfter.Cases {
		wait, ok := retryAfter(c.Value, v.RetryAfter.Now)
		if ok != (c.Ms != nil) || ok && wait.Milliseconds() != *c.Ms {
			t.Errorf("Retry-After %q: %v %v", c.Value, wait, ok)
		}
	}
}
