package module_test

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpclient"
	"seroni.logres.io/go/httpclient/module"
)

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func startLogged(t *testing.T, yaml string, opts ...module.BuildOption) (result, *syncBuf, error) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	logs := &syncBuf{}
	e := map[string]string{"APP_ENV": "test"}
	app := fw.New("clients-test", fw.WithEnvironment(e), fw.WithConfigDir(dir), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}),
		fw.WithLogger(slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))))
	d := module.Declare(app)
	var res result
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		res.clients, err = module.Build(ctx, b, d, opts...)
		res.reg = b.Metrics()
		return nil, err
	})
	if err != nil {
		return res, logs, err
	}
	res.run = run
	t.Cleanup(func() { _ = run.Shutdown() })
	return res, logs, nil
}

func failingServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/fail" {
			w.WriteHeader(500)
			return
		}
		_, _ = w.Write([]byte("{}"))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func hasHealth(t *testing.T, r result, name string) (fw.HealthResult, bool) {
	t.Helper()
	return r.run.Health(t.Context()).Result(name)
}

func TestAConfiguredClientHasTheCircuitBreakerOnWithItsMetricsHealthAndLogs(t *testing.T) {
	srv := failingServer(t)
	noRetry := httpclient.NoRetry()
	p := httpclient.DefaultCircuitBreaker()
	p.MinimumAttempts, p.WindowSize = 2, 2
	r, logs, err := startLogged(t, "http-clients:\n  instances:\n    billing:\n      base-url: "+srv.URL+"\n    plain:\n      base-url: "+srv.URL+"\n",
		module.WithClient("billing", module.DefaultClientOptions().WithRetry(noRetry).WithCircuitBreaker(p)),
		module.WithClient("plain", module.DefaultClientOptions().WithRetry(noRetry).WithCircuitBreaker(httpclient.NoCircuitBreaker())))
	if err != nil {
		t.Fatal(err)
	}
	billing, err := r.clients.Get("billing")
	if err != nil {
		t.Fatal(err)
	}
	plain, err := r.clients.Get("plain")
	if err != nil {
		t.Fatal(err)
	}
	if !billing.Circuit().Enabled() || plain.Circuit().Enabled() {
		t.Fatalf("billing on %v, plain on %v", billing.Circuit().Enabled(), plain.Circuit().Enabled())
	}
	if n := counter(r.reg, "fw_http_client_circuit_state", "billing"); n != 0 {
		t.Fatalf("state series %v, want 0 from the start", n)
	}
	if h, ok := hasHealth(t, r, "http-client:billing"); !ok || h.Status != fw.Up || h.Criticality != fw.Informational {
		t.Fatalf("health %+v %v", h, ok)
	}
	if _, ok := hasHealth(t, r, "http-client:plain"); ok {
		t.Fatal("a client without a breaker has a circuit health check")
	}

	for range 2 {
		if resp, err := billing.Get("/fail").Send(t.Context()); err != nil || resp.Status() != 500 {
			t.Fatalf("%v %v", resp, err)
		}
	}
	if n := counter(r.reg, "fw_http_client_circuit_state", "billing"); n != 1 {
		t.Errorf("state %v, want 1 (open)", n)
	}
	if n := counter(r.reg, "fw_http_client_circuit_opened_total", "billing"); n != 1 {
		t.Errorf("opened_total %v", n)
	}
	h, _ := hasHealth(t, r, "http-client:billing")
	if h.Status != fw.Down || h.Reason != "circuit open" || h.Criticality != fw.Informational {
		t.Errorf("health %+v", h)
	}
	if rep := r.run.Health(t.Context()); !rep.IsReady() {
		t.Error("an open circuit made the application not ready")
	}
	for range 3 {
		if _, err := billing.Get("/fail").Send(t.Context()); err == nil {
			t.Fatal("not refused")
		}
	}
	if n := counter(r.reg, "fw_http_client_circuit_rejected_total", "billing"); n != 3 {
		t.Errorf("rejected_total %v", n)
	}
	// a refusal is not an attempt
	if n := counter(r.reg, "fw_http_client_requests_total", "billing", "GET", "500"); n != 2 {
		t.Errorf("requests_total %v, want 2", n)
	}
	for _, f := range r.reg.Snapshot().Families {
		if f.Name != "fw_http_client_requests_total" && f.Name != "fw_http_client_request_duration_seconds" {
			continue
		}
		for _, s := range f.Samples {
			if strings.Contains(strings.Join(s.LabelValues, ","), "circuit_open") {
				t.Errorf("a refusal was counted in %s: %v", f.Name, s.LabelValues)
			}
		}
	}
	if log := logs.String(); !strings.Contains(log, "level=WARN") || !strings.Contains(log, `msg="circuit opened"`) ||
		!strings.Contains(log, "service=billing") || !strings.Contains(log, "window_attempts=2") ||
		!strings.Contains(log, "window_failures=2") || !strings.Contains(log, "open_for=10s") {
		t.Errorf("the WARN on open:\n%s", log)
	}
	if strings.Count(logs.String(), "circuit opened") != 1 {
		t.Error("refusals were logged")
	}

	billing.Circuit().Reset()
	if n := counter(r.reg, "fw_http_client_circuit_state", "billing"); n != 0 {
		t.Errorf("state after reset %v", n)
	}
	if h, _ := hasHealth(t, r, "http-client:billing"); h.Status != fw.Up {
		t.Errorf("health after reset %+v", h)
	}
	if log := logs.String(); !strings.Contains(log, `msg="circuit closed"`) || !strings.Contains(log, "level=INFO") {
		t.Errorf("the INFO on close:\n%s", log)
	}
	// the client without a breaker never refuses
	for range 30 {
		if _, err := plain.Get("/fail").Send(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if n := counter(r.reg, "fw_http_client_circuit_state", "plain"); n != -1 {
		t.Errorf("a client without a breaker has circuit series: %v", n)
	}
}

func TestTheBreakerIsOnByDefaultForConfiguredAndRegisteredClientsUnlessTheOptionsSayOtherwise(t *testing.T) {
	srv := failingServer(t)
	r, _, err := startLogged(t, "http-clients:\n  instances:\n    billing:\n      base-url: "+srv.URL+"\n",
		module.WithClient("billing", module.DefaultClientOptions()))
	if err != nil {
		t.Fatal(err)
	}
	if d := module.DefaultClientOptions(); d.CircuitBreaker.FailureRateThreshold != 50 || !d.CircuitBreaker.Enabled() {
		t.Fatalf("default %+v", d.CircuitBreaker)
	}
	if c, err := r.clients.Get("billing"); err != nil || !c.Circuit().Enabled() {
		t.Error("a configured client has no breaker")
	}
	u := mustURL(t, srv.URL)
	reg, err := r.clients.Register("reg", u)
	if err != nil {
		t.Fatal(err)
	}
	if !reg.Circuit().Enabled() {
		t.Error("a registered client has no breaker")
	}
	if h, ok := hasHealth(t, r, "http-client:reg"); !ok || h.Status != fw.Up {
		t.Errorf("registered health %+v %v", h, ok)
	}
	off, err := r.clients.Register("off", u, httpclient.CircuitBreaker(httpclient.NoCircuitBreaker()))
	if err != nil {
		t.Fatal(err)
	}
	if off.Circuit().Enabled() {
		t.Error("the option to turn it off was ignored")
	}
	if _, ok := hasHealth(t, r, "http-client:off"); ok {
		t.Error("health for a client with no breaker")
	}
	// a registered client's refusals are counted too
	p := httpclient.DefaultCircuitBreaker()
	p.MinimumAttempts, p.WindowSize = 1, 1
	tight, err := r.clients.Register("tight", u, httpclient.CircuitBreaker(p), httpclient.Retry(httpclient.NoRetry()))
	if err != nil {
		t.Fatal(err)
	}
	_, _ = tight.Get("/fail").Send(t.Context())
	_, _ = tight.Get("/fail").Send(t.Context())
	if n := counter(r.reg, "fw_http_client_circuit_rejected_total", "tight"); n != 1 {
		t.Errorf("rejected_total %v", n)
	}
	if n := counter(r.reg, "fw_http_client_circuit_opened_total", "tight"); n != 1 {
		t.Errorf("opened_total %v", n)
	}
}

func TestACircuitBreakerPolicyOutOfRangeIsAStartUpProblemNamingTheClient(t *testing.T) {
	srv := failingServer(t)
	bad := httpclient.DefaultCircuitBreaker()
	bad.HalfOpenProbes = 0
	_, _, err := startLogged(t, "http-clients:\n  instances:\n    billing:\n      base-url: "+srv.URL+"\n",
		module.WithClient("billing", module.DefaultClientOptions().WithCircuitBreaker(bad)))
	mustContain(t, err, "billing", "halfOpenProbes")
	if err := module.DefaultClientOptions().WithCircuitBreaker(httpclient.CircuitBreakerPolicy{}).Validate(); err == nil {
		t.Error("the zero policy was accepted")
	}
}
