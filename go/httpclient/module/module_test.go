package module_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpclient"
	"seroni.logres.io/go/httpclient/module"
	"seroni.logres.io/go/metrics"
)

type seenRequest struct {
	*http.Request
	body string
}

type seen struct {
	mu   sync.Mutex
	reqs []seenRequest
}

func (s *seen) add(r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reqs = append(s.reqs, seenRequest{Request: r.Clone(context.Background()), body: string(b)})
}

func (s *seen) get() []seenRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]seenRequest(nil), s.reqs...)
}

func server(t *testing.T) (*httptest.Server, *seen) {
	t.Helper()
	s := &seen{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.add(r)
		if r.URL.Path == "/oauth/token" {
			_, _ = w.Write([]byte(`{"access_token":"tok","token_type":"Bearer","expires_in":300}`))
			return
		}
		_, _ = fmt.Fprintf(w, `{"id":%q}`, r.Header.Get("Authorization"))
	}))
	t.Cleanup(srv.Close)
	return srv, s
}

type result struct {
	clients *module.Clients
	reg     *metrics.Registry
	run     *fw.Running
}

// start declares the module, writes application.yaml and builds in a started application.
func start(t *testing.T, yaml string, env map[string]string) (result, error) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	e := map[string]string{"APP_ENV": "test"}
	maps.Copy(e, env)
	app := fw.New("clients-test", fw.WithEnvironment(e), fw.WithConfigDir(dir), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	d := module.Declare(app)
	var res result
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		res.clients, err = module.Build(ctx, b, d)
		res.reg = b.Metrics()
		return nil, err
	})
	if err != nil {
		return res, err
	}
	res.run = run
	t.Cleanup(func() { _ = run.Shutdown() })
	return res, nil
}

func problems(err error) []string {
	var se *fw.StartupError
	if !errors.As(err, &se) {
		return []string{fmt.Sprint(err)}
	}
	out := make([]string, len(se.Problems))
	for i, p := range se.Problems {
		out[i] = p.String()
	}
	return out
}

func mustContain(t *testing.T, err error, parts ...string) {
	t.Helper()
	if err == nil {
		t.Fatalf("no error, want one containing %q", parts)
	}
	all := strings.Join(problems(err), "\n")
	for _, p := range parts {
		if !strings.Contains(all, p) {
			t.Errorf("startup problems do not contain %q:\n%s", p, all)
		}
	}
}

func counter(reg *metrics.Registry, name string, labels ...string) float64 {
	for _, f := range reg.Snapshot().Families {
		if f.Name != name {
			continue
		}
		for _, s := range f.Samples {
			if strings.Join(s.LabelValues, ",") == strings.Join(labels, ",") {
				return s.Value
			}
		}
	}
	return -1
}

func TestARegisteredClientSendsTheCorrelationIDAndIsMeasured(t *testing.T) {
	srv, got := server(t)
	r, err := start(t, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.clients.Register("billing", mustURL(t, srv.URL+"/v1"), httpclient.Retry(httpclient.NoRetry())); err != nil {
		t.Fatal(err)
	}
	cx := fw.ContextFor(fw.MustClientID("acme"))
	c, err := r.clients.For("billing", cx)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := c.Get("/ping").Send(t.Context())
	if err != nil || resp.Status() != 200 {
		t.Fatalf("%v %v", resp, err)
	}
	req := got.get()[0]
	if req.URL.Path != "/v1/ping" || req.Header.Get("X-Correlation-Id") != cx.Correlation().String() {
		t.Fatalf("request %s %v", req.URL.Path, req.Header)
	}
	if req.Header.Get("X-FlowCatalyst-Client") != "" {
		t.Fatal("the client id is sent to other services")
	}
	if n := counter(r.reg, "fw_http_client_requests_total", "billing", "GET", "200"); n != 1 {
		t.Fatalf("requests_total = %v", n)
	}
	if n := counter(r.reg, "fw_http_client_request_duration_seconds", "billing", "GET"); n < 0 {
		t.Fatalf("duration series missing")
	}
	plain, _ := r.clients.Get("billing")
	_, _ = plain.Get("/ping").Send(t.Context())
	if got.get()[1].Header.Get("X-Correlation-Id") != "" {
		t.Fatal("Get adds a correlation id")
	}
	if names := r.clients.Names(); len(names) != 1 || names[0] != "billing" {
		t.Fatalf("names %v", names)
	}
	if _, err := r.clients.Get("nope"); err == nil || !strings.Contains(err.Error(), "billing") {
		t.Fatalf("unknown client: %v", err)
	}
}

func TestTheRequestTimeoutAndRetryFromCodeApply(t *testing.T) {
	var mu sync.Mutex
	hits := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		hits++
		mu.Unlock()
		if r.URL.Path == "/slow" {
			select {
			case <-time.After(2 * time.Second):
			case <-r.Context().Done():
			}
		}
		w.WriteHeader(503)
	}))
	defer srv.Close()
	r, err := start(t, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	c, err := r.clients.Register("slow", mustURL(t, srv.URL),
		httpclient.RequestTimeout(100*time.Millisecond),
		httpclient.Retry(httpclient.NoRetry()))
	if err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	_, err = c.Get("/slow").Send(t.Context())
	if he, ok := errors.AsType[*httpclient.Error](err); !ok || he.Kind != httpclient.KindTimeout || time.Since(started) > time.Second {
		t.Fatalf("err = %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if hits != 1 {
		t.Fatalf("hits %d: NoRetry from code did not apply", hits)
	}
}

func TestTheEngineSettingIsConfigurationWithItsDefaultAndRange(t *testing.T) {
	if _, err := start(t, "", nil); err != nil {
		t.Fatalf("default: %v", err)
	}
	for _, ok := range []string{"1", "50", "1000"} {
		if _, err := start(t, "", map[string]string{"HTTP_CLIENT_MAX_CONNECTIONS_PER_HOST": ok}); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
	for _, bad := range []string{"0", "1001", "-3", "many"} {
		_, err := start(t, "", map[string]string{"HTTP_CLIENT_MAX_CONNECTIONS_PER_HOST": bad})
		mustContain(t, err, "http-client.max-connections-per-host")
	}
	_, err := start(t, "http-client:\n  max-connections-per-host: 2000\n", nil)
	mustContain(t, err, "http-client.max-connections-per-host", "must be 1 to 1000", "application.yaml")
}

func TestAMisspeltHTTPClientKeyFailsAndEventLoopsIsNotAKey(t *testing.T) {
	_, err := start(t, "http-client:\n  max-connection-per-host: 3\n", nil)
	mustContain(t, err, "http-client.max-connection-per-host", "max-connections-per-host")
	_, err = start(t, "http-client:\n  event-loops: 2\n", nil)
	mustContain(t, err, "http-client.event-loops", "unknown")
}

func TestRemovedHTTPClientsSectionFailsStartUpNamingRegister(t *testing.T) {
	cases := map[string]string{
		"http-clients.default":                     "http-clients:\n  default: billing\n",
		"http-clients.instances.billing.base-url":  "http-clients:\n  instances:\n    billing:\n      base-url: https://billing.example.com\n",
		"http-clients.instances.billing.auth.type": "http-clients:\n  instances:\n    billing:\n      auth:\n        type: bearer\n",
		"http-clients.verbose":                     "http-clients:\n  verbose: true\n",
	}
	for key, yaml := range cases {
		t.Run(key, func(t *testing.T) {
			_, err := start(t, yaml, nil)
			mustContain(t, err, key, "moved to code", "clients.Register")
		})
	}
}

func TestRegisterReplaceUnregisterAndCreate(t *testing.T) {
	srv1, got1 := server(t)
	srv2, got2 := server(t)
	r, err := start(t, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	u1 := mustURL(t, srv1.URL)
	u2 := mustURL(t, srv2.URL)

	c1, err := r.clients.Register("extra", u1, httpclient.Retry(httpclient.NoRetry()))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c1.Get("/x").Send(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n := counter(r.reg, "fw_http_client_requests_total", "extra", "GET", "200"); n != 1 {
		t.Fatalf("a registered client is not measured: %v", n)
	}
	if _, err := r.clients.Register("extra", u1); err == nil {
		t.Fatal("a name registered twice")
	}
	if got := r.clients.Names(); len(got) != 1 || got[0] != "extra" {
		t.Fatalf("names %v", got)
	}

	// Replace swaps the target atomically without duplicating the name.
	c2, err := r.clients.Replace("extra", u2, httpclient.Retry(httpclient.NoRetry()))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c2.Get("/y").Send(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(got1.get()) != 1 || len(got2.get()) != 1 {
		t.Fatalf("got1=%d got2=%d", len(got1.get()), len(got2.get()))
	}
	if got := r.clients.Names(); len(got) != 1 || got[0] != "extra" {
		t.Fatalf("names after replace: %v", got)
	}

	// Unregister removes the client and is idempotent.
	if !r.clients.Unregister("extra") {
		t.Fatal("Unregister returned false for existing client")
	}
	if r.clients.Unregister("extra") {
		t.Fatal("Unregister returned true twice")
	}
	if _, err := r.clients.Get("extra"); err == nil {
		t.Fatal("Get found an unregistered client")
	}
	if len(r.clients.Names()) != 0 {
		t.Fatalf("names after unregister: %v", r.clients.Names())
	}

	// Create builds a standalone registry outside fw.App.
	eng, err := httpclient.NewEngine()
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()
	reg, err := metrics.NewRegistry()
	if err != nil {
		t.Fatal(err)
	}
	standalone, err := module.Create(eng, reg)
	if err != nil {
		t.Fatal(err)
	}
	sc, err := standalone.Register("solo", u1, httpclient.Retry(httpclient.NoRetry()))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sc.Get("/z").Send(t.Context()); err != nil {
		t.Fatal(err)
	}
	if n := counter(reg, "fw_http_client_requests_total", "solo", "GET", "200"); n != 1 {
		t.Fatalf("standalone requests_total = %v", n)
	}
}

func TestTheEngineIsClosedAtShutdown(t *testing.T) {
	srv, _ := server(t)
	r, err := start(t, "", nil)
	if err != nil {
		t.Fatal(err)
	}
	c, err := r.clients.Register("x", mustURL(t, srv.URL))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Get("/x").Send(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := r.run.Shutdown(); err != nil {
		t.Fatal(err)
	}
	_, err = c.Get("/x").Send(t.Context())
	if he, ok := errors.AsType[*httpclient.Error](err); !ok || he.Kind != httpclient.KindClosed {
		t.Fatalf("after shutdown: %v", err)
	}
}

func mustURL(t *testing.T, s string) *url.URL {
	t.Helper()
	u, err := url.Parse(s)
	if err != nil {
		t.Fatal(err)
	}
	return u
}
