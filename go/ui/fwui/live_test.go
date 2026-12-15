package fwui_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/a-h/templ"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/locks/dblock"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/views"
)

func TestMain(m *testing.M) { fwtest.Main(m) }

// startLive starts an application with the postgres push log and the UI module, and returns its
// pushes, its UI module and its metrics.
func startLive(t *testing.T) (*push.Pushes, *fwui.Module, *metrics.Registry) {
	t.Helper()
	dbURL := fwtest.NewDatabase(t).URL
	db, err := database.Open(t.Context(), "main", dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	if err := database.ApplyMigrations(t.Context(), db, []fw.MigrationSet{
		{Module: dblock.ModuleID, Files: dblock.Migrations()},
		{Module: partitions.ModuleID, Files: partitions.Migrations()},
		{Module: push.ModuleID, Files: push.Migrations()},
	}, slog.New(slog.DiscardHandler)); err != nil {
		t.Fatal(err)
	}

	env := map[string]string{
		"APP_ENV":                     "test",
		"DATABASE_INSTANCES_MAIN_URL": dbURL,
		"PUSH_DRIVER":                 "postgres",
		"PUSH_STREAM_SECRET":          "0123456789abcdef0123456789abcdef",
		"PUSH_TICKET_KEY":             "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc",
		"PUSH_RELAY_INTERVAL":         "50ms",
	}
	configDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(configDir, "application.yaml"), []byte("database:\n  instances:\n    main: { url: placeholder }\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	app := fw.New("orders", fw.WithEnvironment(env), fw.WithConfigDir(configDir), fw.WithOutput(io.Discard, io.Discard))
	dbd := database.Declare(app)
	partsDecl := partitions.Declare(app)
	lkd := locks.Declare(app)
	pd := push.Declare(app)
	pd.Topic("orders:board:{id}", push.Requires("orders:board:view"))
	uid := fwui.Declare(app)

	var (
		pushes *push.Pushes
		uim    *fwui.Module
		reg    *metrics.Registry
	)
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		lks, err := locks.Build(ctx, b, lkd, locks.WithStore("main", func(context.Context, *fw.Boot) (locks.Store, error) {
			return dblock.NewStore(db), nil
		}))
		if err != nil {
			return nil, err
		}
		// the postgres push log is a partitioned table: the partition manager is built first
		dbs, err := database.Connect(ctx, b, dbd)
		if err != nil {
			return nil, err
		}
		parts, err := partitions.Build(ctx, b, partsDecl, dbs, partitions.WithTable(push.LogTable()))
		if err != nil {
			return nil, err
		}
		pushes, err = pd.Build(ctx, b, db, lks, push.LogPartitions(parts))
		if err != nil {
			return nil, err
		}
		reg = b.Metrics()
		uim, err = uid.Build(b)
		return nil, err
	})
	if err != nil {
		t.Fatalf("app.Start: %v", err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return pushes, uim, reg
}

func TestLiveBridgePushesCoalescedDatastarMorphs(t *testing.T) {
	pushes, uim, _ := startLive(t)
	acme := fw.MustClientID("acme")
	beta := fw.MustClientID("beta")
	cxAcme := fw.ContextFor(acme).WithPrincipal(fw.MustPrincipalID("usr_1"))
	cxBeta := fw.ContextFor(beta).WithPrincipal(fw.MustPrincipalID("usr_2"))

	var renders atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = fwui.Live(w, r, uim.Views(), pushes, cxAcme, []string{"orders:board:main"},
			func(_ context.Context, p *views.Patches) error {
				n := renders.Load() + 1
				if err := p.Outer(templ.Raw(`<div id="board">v` + string(rune('0'+n)) + `</div>`)); err != nil {
					return err
				}
				renders.Store(n)
				return nil
			},
			fwui.WithDebounce(40*time.Millisecond),
		)
	}))
	t.Cleanup(srv.Close)

	reqCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, srv.URL, http.NoBody)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()

	deadline := time.Now().Add(15 * time.Second)
	for renders.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}
	if renders.Load() != 1 {
		t.Fatalf("expected initial render count 1, got %d", renders.Load())
	}

	// Publish a burst of 5 pushes for acme + 1 push for beta (must be isolated from acme!).
	for range 5 {
		p, err := push.New("orders:board:main", "changed", map[string]int{"n": 1})
		if err != nil {
			t.Fatal(err)
		}
		if err := pushes.PublishAlone(t.Context(), cxAcme, p); err != nil {
			t.Fatal(err)
		}
	}
	pBeta, _ := push.New("orders:board:main", "changed", map[string]int{"n": 99})
	if err := pushes.PublishAlone(t.Context(), cxBeta, pBeta); err != nil {
		t.Fatal(err)
	}

	// Burst should trigger a coalesced re-render (2 total, not 6!). The stream is read until the
	// patch has arrived: a render is counted before its patch reaches the wire.
	text := readUntil(resp.Body, `<div id="board">v2</div>`, 15*time.Second)
	time.Sleep(100 * time.Millisecond) // a render the coalescing failed to prevent would be counted now
	cancel()
	if !strings.Contains(text, "event: datastar-patch-elements") || !strings.Contains(text, `<div id="board">v2</div>`) {
		t.Fatalf("expected coalesced v2 patch in SSE output, got:\n%s", text)
	}
	if got := renders.Load(); got > 3 {
		t.Fatalf("expected burst pushes to coalesce, got %d renders", got)
	}
}

// The first render runs only once the watch is open: a change made right after the render's read
// is delivered and rendered, never left for the next push.
func TestLiveRendersFirstOnlyOnceTheWatchIsOpen(t *testing.T) {
	pushes, uim, reg := startLive(t)
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))

	var renders, openAtFirst atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = fwui.Live(w, r, uim.Views(), pushes, cx, []string{"orders:board:main"},
			func(ctx context.Context, p *views.Patches) error {
				n := renders.Add(1)
				if n == 1 {
					openAtFirst.Store(int32(gauge(reg, "fw_push_streams_open")))
					// the change right after the first render's read, handed to every stream
					// before the render returns
					before := pushes.Cursor()
					c, err := push.New("orders:board:main", "changed", map[string]int{"n": 1})
					if err != nil {
						return err
					}
					if err := pushes.PublishAlone(ctx, cx, c); err != nil {
						return err
					}
					for pushes.Cursor() == before && ctx.Err() == nil {
						time.Sleep(5 * time.Millisecond)
					}
				}
				return p.Outer(templ.Raw(`<div id="board">w` + string(rune('0'+n)) + `</div>`))
			},
			fwui.WithDebounce(0),
		)
	}))
	t.Cleanup(srv.Close)

	reqCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, srv.URL, http.NoBody)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	text := readUntil(resp.Body, `<div id="board">w2</div>`, 15*time.Second)
	cancel()
	if got := openAtFirst.Load(); got != 1 {
		t.Fatalf("%d push streams open at the first render, want the watch's one", got)
	}
	if !strings.Contains(text, `<div id="board">w2</div>`) {
		t.Fatalf("the change made right after the first render was not rendered:\n%s", text)
	}
}

// gauge reads a series without labels from a registry snapshot (0 when absent).
func gauge(reg *metrics.Registry, name string) float64 {
	for _, f := range reg.Snapshot().Families {
		if f.Name == name {
			for _, s := range f.Samples {
				if len(s.LabelValues) == 0 {
					return s.Value
				}
			}
		}
	}
	return 0
}

func TestLiveBridgeFallbackPollWithoutPushHub(t *testing.T) {
	app := fw.New("orders", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}), fw.WithConfigDir(t.TempDir()), fw.WithOutput(io.Discard, io.Discard))
	uid := fwui.Declare(app)
	var uim *fwui.Module
	run, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		uim, err = uid.Build(b)
		return nil, err
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })

	var renders atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = fwui.Live(w, r, uim.Views(), nil, fw.ContextFor(fw.MustClientID("acme")), []string{"orders:board:main"},
			func(_ context.Context, p *views.Patches) error {
				n := renders.Load() + 1
				if err := p.Outer(templ.Raw(`<div id="board">p` + string(rune('0'+n)) + `</div>`)); err != nil {
					return err
				}
				renders.Store(n)
				return nil
			},
			fwui.WithFallbackPoll(30*time.Millisecond),
		)
	}))
	t.Cleanup(srv.Close)

	reqCtx, cancel := context.WithCancel(t.Context())
	req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, srv.URL, http.NoBody)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	text := readUntil(resp.Body, `<div id="board">p2</div>`, 15*time.Second)
	cancel()
	_ = resp.Body.Close()
	if !strings.Contains(text, `<div id="board">p2</div>`) {
		t.Fatalf("expected fallback poll p2 in SSE body, got:\n%s", text)
	}
}

// readUntil reads the stream until it holds want or d has passed, and returns what it read. The
// read goes on in a goroutine that ends when the caller cancels the request.
func readUntil(body io.Reader, want string, d time.Duration) string {
	var (
		mu  sync.Mutex
		got strings.Builder
	)
	found := make(chan struct{})
	go func() {
		buf := make([]byte, 4096)
		closed := false
		for {
			n, err := body.Read(buf)
			mu.Lock()
			got.Write(buf[:n])
			has := strings.Contains(got.String(), want)
			mu.Unlock()
			if has && !closed {
				close(found)
				closed = true
			}
			if err != nil {
				return
			}
		}
	}()
	select {
	case <-found:
	case <-time.After(d):
	}
	mu.Lock()
	defer mu.Unlock()
	return got.String()
}

func TestLiveBridgeSendsHeartbeatWhenIdle(t *testing.T) {
	app := fw.New("orders", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}), fw.WithConfigDir(t.TempDir()), fw.WithOutput(io.Discard, io.Discard))
	uid := fwui.Declare(app)
	var uim *fwui.Module
	run, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		uim, err = uid.Build(b)
		return nil, err
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = fwui.Live(w, r, uim.Views(), nil, fw.ContextFor(fw.MustClientID("acme")), []string{"orders:board:main"},
			func(_ context.Context, p *views.Patches) error {
				return p.Outer(templ.Raw(`<div id="board">v1</div>`))
			},
			fwui.WithFallbackPoll(0),
			fwui.WithHeartbeat(25*time.Millisecond),
		)
	}))
	t.Cleanup(srv.Close)

	reqCtx, cancel := context.WithCancel(t.Context())
	req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, srv.URL, http.NoBody)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(80 * time.Millisecond)
	cancel()
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !strings.Contains(string(body), ": ping\n\n") {
		t.Fatalf("expected SSE heartbeat comment in body, got:\n%s", string(body))
	}
}
