package logres_test

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
)

type testFlagPlatform struct {
	server *httptest.Server

	mu              sync.Mutex
	revision        int
	snapshot        string
	snapshotCalls   int
	notModifiedHits int
	syncCalls       int
	lastSyncBody    string
	lastOverrideReq struct {
		method     string
		path       string
		onBehalfOf string
		body       string
	}
	overrideStatus int
	overrideBody   string
	failSnapshot   atomic.Bool

	watchMu   sync.Mutex
	watchSubs map[chan string]struct{}
}

func newTestFlagPlatform(t *testing.T) *testFlagPlatform {
	t.Helper()
	p := &testFlagPlatform{
		revision:       1,
		overrideStatus: http.StatusOK,
		overrideBody:   `{}`,
		watchSubs:      map[chan string]struct{}{},
	}
	p.snapshot = `{"application":"orders","revision":"1","flags":[{"key":"locating.enabled","valueType":"BOOL","killed":false,"defaultValue":null,"salt":"s1","clientOverrides":{"clt_0ACME":{"clientIdentifier":"acme","locked":false,"value":true}}}]}`

	mux := http.NewServeMux()
	mux.HandleFunc("POST /oauth/token", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"test-token","token_type":"Bearer","expires_in":3600}`)
	})
	mux.HandleFunc("POST /api/applications/orders/flags/sync", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		p.mu.Lock()
		p.syncCalls++
		p.lastSyncBody = string(body)
		p.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"applicationCode":"orders","created":2,"updated":0,"orphaned":1,"syncedKeys":["locating.enabled","routing.solver"],"revision":"1"}`)
	})
	mux.HandleFunc("GET /api/applications/orders/flags/snapshot", func(w http.ResponseWriter, r *http.Request) {
		if p.failSnapshot.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error":"UNAVAILABLE","message":"down"}`)
			return
		}
		p.mu.Lock()
		p.snapshotCalls++
		rev := fmt.Sprintf("%d", p.revision)
		etag := `"` + rev + `"`
		snap := p.snapshot
		if strings.TrimSpace(r.Header.Get("If-None-Match")) == etag {
			p.notModifiedHits++
			p.mu.Unlock()
			w.Header().Set("ETag", etag)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		p.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", etag)
		_, _ = io.WriteString(w, snap)
	})
	mux.HandleFunc("GET /api/applications/orders/flags/watch", func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flusher", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)

		ch := make(chan string, 4)
		p.watchMu.Lock()
		p.watchSubs[ch] = struct{}{}
		p.watchMu.Unlock()
		defer func() {
			p.watchMu.Lock()
			delete(p.watchSubs, ch)
			p.watchMu.Unlock()
		}()

		p.mu.Lock()
		cur := fmt.Sprintf("%d", p.revision)
		p.mu.Unlock()
		_, _ = fmt.Fprintf(w, "event: rev\ndata: {\"revision\":%q}\n\n", cur)
		flusher.Flush()

		for {
			select {
			case <-r.Context().Done():
				return
			case rev := <-ch:
				_, _ = fmt.Fprintf(w, "event: rev\ndata: {\"revision\":%q}\n\n", rev)
				flusher.Flush()
			}
		}
	})
	mux.HandleFunc("/api/applications/orders/flags/", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		p.mu.Lock()
		p.lastOverrideReq.method = r.Method
		p.lastOverrideReq.path = r.URL.Path
		p.lastOverrideReq.onBehalfOf = r.Header.Get("X-On-Behalf-Of")
		p.lastOverrideReq.body = string(body)
		status := p.overrideStatus
		respBody := p.overrideBody
		p.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		if status != http.StatusNoContent {
			_, _ = io.WriteString(w, respBody)
		}
	})

	p.server = httptest.NewServer(mux)
	t.Cleanup(p.server.Close)
	return p
}

func (p *testFlagPlatform) setSnapshot(rev int, snap string) {
	p.mu.Lock()
	p.revision = rev
	p.snapshot = snap
	p.mu.Unlock()

	p.watchMu.Lock()
	for ch := range p.watchSubs {
		select {
		case ch <- fmt.Sprintf("%d", rev):
		default:
		}
	}
	p.watchMu.Unlock()
}

var (
	flagLocating = flags.Bool("locating.enabled", false).
			Description("Resolve addresses via Pinpoint").
			Governance(flags.GovernanceClientManaged).
			ExposeToClient()
	flagSolver = flags.Enum("routing.solver", "standard", "standard", "integral").
			Description("Routing backend").
			Lifecycle(flags.LifecycleRelease)
)

func startPlatformFlagsApp(t *testing.T, srv *testFlagPlatform, env map[string]string, opts ...flags.BuildOption) (*logres.Platform, *flags.Flags, *fw.Running) {
	t.Helper()
	e := map[string]string{
		"APP_ENV":                    "test",
		"FLOWCATALYST_BASE_URL":      srv.server.URL,
		"FLOWCATALYST_APPLICATION":   "orders",
		"FLOWCATALYST_CLIENT_ID":     "orders-svc",
		"FLOWCATALYST_CLIENT_SECRET": "orders-secret",
	}
	maps.Copy(e, env)
	app := fw.New("orders", fw.WithEnvironment(e), fw.WithConfigDir(t.TempDir()), fw.WithOutput(io.Discard, io.Discard))
	fd := flags.Declare(app, flagLocating.Definition(), flagSolver.Definition())
	fcd := logres.Declare(app)

	var (
		fc *logres.Platform
		fl *flags.Flags
	)
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		fc, err = logres.Build(ctx, b, fcd, logres.WithFlags(fd))
		if err != nil {
			return nil, err
		}
		allOpts := append([]flags.BuildOption{
			flags.WithDriver(logres.PlatformFlags(fc.Client())),
			flags.PollInterval(10 * time.Second),
		}, opts...)
		fl, err = flags.Build(ctx, b, fd, allOpts...)
		if err != nil {
			return nil, err
		}
		return nil, nil
	})
	if err != nil {
		t.Fatalf("app.Start: %v", err)
	}
	if fc == nil || fl == nil {
		t.Fatal("app.Start did not build flowcatalyst and flags")
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return fc, fl, run
}

func TestPlatformFlagsSyncAndDryRun(t *testing.T) {
	srv := newTestFlagPlatform(t)
	fc, _, _ := startPlatformFlagsApp(t, srv, nil)

	dry, err := fc.Sync(t.Context(), logres.SyncDryRun)
	if err != nil {
		t.Fatalf("dry run: %v", err)
	}
	dryRes, ok := dry.Of(logres.CategoryFlags)
	if !ok || dryRes.Outcome != logres.OutcomeWouldSync || dryRes.Sent != 3 { // the application's two and the framework's tracing-capture
		t.Fatalf("dry result = %+v", dryRes)
	}
	srv.mu.Lock()
	if srv.syncCalls != 0 {
		t.Fatalf("dry run sent %d sync calls", srv.syncCalls)
	}
	srv.mu.Unlock()

	report, err := fc.Sync(t.Context(), logres.SyncApply)
	if err != nil {
		t.Fatalf("sync apply: %v", err)
	}
	res, ok := report.Of(logres.CategoryFlags)
	if !ok || res.Outcome != logres.OutcomeSynced || res.Created != 2 || res.Message != "1 orphaned" {
		t.Fatalf("apply result = %+v", res)
	}
	srv.mu.Lock()
	body := srv.lastSyncBody
	srv.mu.Unlock()
	if !strings.Contains(body, `"locating.enabled"`) || !strings.Contains(body, `"routing.solver"`) || !strings.Contains(body, `"tracing-capture"`) {
		t.Fatalf("sync payload missing flags: %s", body)
	}
}

func TestPlatformFlagsSnapshotETagAndLiveSSEWatch(t *testing.T) {
	srv := newTestFlagPlatform(t)
	fc, fl, _ := startPlatformFlagsApp(t, srv, nil)

	// Initial load evaluated acme by both canonical id and clientIdentifier alias.
	cxByID := fw.ContextFor(fw.MustClientID("clt_0ACME")).WithPrincipal(fw.MustPrincipalID("usr_1"))
	cxBySlug := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))
	if !fl.Enabled(cxByID, flagLocating) {
		t.Fatal("expected locating.enabled=true for clt_0ACME")
	}
	if !fl.Enabled(cxBySlug, flagLocating) {
		t.Fatal("expected locating.enabled=true for acme alias")
	}
	if got := fc.Client().CanonicalClient("acme"); got != "clt_0ACME" {
		t.Fatalf("CanonicalClient(acme) = %q, want clt_0ACME", got)
	}

	// Second refresh sends If-None-Match and receives 304 Not Modified.
	if err := fl.Refresh(t.Context()); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	srv.mu.Lock()
	hits := srv.notModifiedHits
	srv.mu.Unlock()
	if hits == 0 {
		t.Fatal("expected 304 Not Modified on unchanged refresh")
	}

	// Wait briefly for SSE subscriber to connect, then push revision 2 killing the flag.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		srv.watchMu.Lock()
		n := len(srv.watchSubs)
		srv.watchMu.Unlock()
		if n > 0 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	srv.setSnapshot(2, `{"application":"orders","revision":"2","flags":[{"key":"locating.enabled","valueType":"BOOL","killed":true,"defaultValue":null,"salt":"s1","clientOverrides":{"clt_0ACME":{"clientIdentifier":"acme","locked":false,"value":true}}},{"key":"routing.solver","valueType":"ENUM","killed":false,"defaultValue":"integral","salt":"s2"}]}`)

	deadline = time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if fl.Revision() == "2" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if fl.Revision() != "2" {
		t.Fatalf("expected live SSE watch to update revision to 2, got %q", fl.Revision())
	}
	if fl.Enabled(cxByID, flagLocating) {
		t.Fatal("expected killed flag to evaluate false")
	}
	if got := flags.Variant(fl, cxByID, flagSolver); got != "integral" {
		t.Fatalf("routing.solver = %q, want integral", got)
	}
}

func TestPlatformFlagsColdStartResilienceAndStaleIfError(t *testing.T) {
	srv := newTestFlagPlatform(t)
	srv.failSnapshot.Store(true)

	// Default BootErrorPolicy is UseDefaultsAndRetry: app starts cleanly and serves code defaults.
	_, fl, _ := startPlatformFlagsApp(t, srv, nil)
	cx := fw.ContextFor(fw.MustClientID("clt_0ACME")).WithPrincipal(fw.MustPrincipalID("usr_1"))
	if fl.Enabled(cx, flagLocating) {
		t.Fatal("expected fail-closed code default false during cold-start outage")
	}
	if err := fl.HealthCheck(t.Context()); err == nil {
		t.Fatal("expected degraded health check before first successful load")
	}

	// Platform recovers -> refresh loads snapshot -> health turns UP.
	srv.failSnapshot.Store(false)
	if err := fl.Refresh(t.Context()); err != nil {
		t.Fatalf("Refresh after recovery: %v", err)
	}
	if !fl.Enabled(cx, flagLocating) {
		t.Fatal("expected override true after recovery")
	}
	if err := fl.HealthCheck(t.Context()); err != nil {
		t.Fatalf("expected healthy after load: %v", err)
	}

	// Subsequent failure preserves last snapshot (staleIfError).
	srv.failSnapshot.Store(true)
	if err := fl.Refresh(t.Context()); err == nil {
		t.Fatal("expected refresh error during outage")
	}
	if !fl.Enabled(cx, flagLocating) {
		t.Fatal("expected staleIfError to keep serving last snapshot value true")
	}
}

func TestPlatformFlagsManagerProxyOnBehalfOfAndErrors(t *testing.T) {
	srv := newTestFlagPlatform(t)
	_, fl, _ := startPlatformFlagsApp(t, srv, nil)
	mgr, ok := fl.Manager()
	if !ok {
		t.Fatal("expected platform driver to provide Manager")
	}

	cx := fw.ContextFor(fw.MustClientID("clt_0ACME")).WithPrincipal(fw.MustPrincipalID("usr_admin42"))

	// Explicitly setting false MUST emit "value":false on the wire (never dropped by omitempty).
	if _, err := mgr.SetClientOverride(t.Context(), cx, "locating.enabled", "clt_0ACME", flags.ClientOverrideInput{
		Value:    false,
		SetValue: true,
	}); err != nil {
		t.Fatalf("SetClientOverride: %v", err)
	}
	srv.mu.Lock()
	req := srv.lastOverrideReq
	srv.mu.Unlock()
	if req.method != "PUT" || req.path != "/api/applications/orders/flags/locating.enabled/clients/clt_0ACME" {
		t.Fatalf("unexpected request: %+v", req)
	}
	if req.onBehalfOf != "usr_admin42" {
		t.Fatalf("X-On-Behalf-Of = %q, want usr_admin42", req.onBehalfOf)
	}
	var sent map[string]any
	if err := json.Unmarshal([]byte(req.body), &sent); err != nil {
		t.Fatalf("unmarshal sent body: %v (%s)", err, req.body)
	}
	v, hasVal := sent["value"]
	if !hasVal || v != false {
		t.Fatalf("expected explicit value=false in JSON body, got %s", req.body)
	}

	// Verify FLAG_LOCKED maps to flags.ErrLocked.
	srv.mu.Lock()
	srv.overrideStatus = http.StatusForbidden
	srv.overrideBody = `{"error":"FLAG_LOCKED","message":"Client override is locked by a platform operator"}`
	srv.mu.Unlock()
	if _, err := mgr.SetClientOverride(t.Context(), cx, "locating.enabled", "clt_0ACME", flags.ClientOverrideInput{
		Value:    true,
		SetValue: true,
	}); !errors.Is(err, flags.ErrLocked) {
		t.Fatalf("expected flags.ErrLocked, got %v", err)
	}

	// Verify FLAG_OPERATORS_ONLY maps to flags.ErrOperatorsOnly.
	srv.mu.Lock()
	srv.overrideStatus = http.StatusForbidden
	srv.overrideBody = `{"error":"FLAG_OPERATORS_ONLY","message":"Operators only"}`
	srv.mu.Unlock()
	if _, err := mgr.DeleteClientOverride(t.Context(), cx, "locating.enabled", "clt_0ACME"); !errors.Is(err, flags.ErrOperatorsOnly) {
		t.Fatalf("expected flags.ErrOperatorsOnly, got %v", err)
	}
}
