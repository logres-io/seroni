package fwui_test

import (
	"context"
	"io"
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
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/ui/fwui"
	"seroni.logres.io/go/ui/views"
)

func TestMain(m *testing.M) { fwtest.Main(m) }

// startLive starts a service with the push module (push.driver platform: no stream, no route) and
// the UI module, and returns its pushes and its UI module.
func startLive(t *testing.T) (*push.Pushes, *fwui.Module) {
	t.Helper()
	dbURL := fwtest.NewDatabase(t).URL
	db, err := database.Open(t.Context(), "main", dbURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)

	env := map[string]string{
		"APP_ENV":                     "test",
		"DATABASE_INSTANCES_MAIN_URL": dbURL,
		"PUSH_TICKET_KEY":             "test-2026-a:5BgJptHbkz4uIeRqgLz3Ws_38Ovwi1uCpSdyW45yMdc",
	}
	configDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(configDir, "application.yaml"), []byte("database:\n  instances:\n    main: { url: placeholder }\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	app := fw.New("orders", fw.WithEnvironment(env), fw.WithConfigDir(configDir), fw.WithOutput(io.Discard, io.Discard))
	pd := push.Declare(app)
	pd.Topic("orders:board:{id}", push.Requires("orders:board:view"))
	uid := fwui.Declare(app)

	var (
		pushes *push.Pushes
		uim    *fwui.Module
	)
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		pushes, err = pd.Build(ctx, b, db, nil)
		if err != nil {
			return nil, err
		}
		uim, err = uid.Build(b)
		return nil, err
	})
	if err != nil {
		t.Fatalf("app.Start: %v", err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return pushes, uim
}

// A service hosts no push stream: Live renders on connect and then at its poll interval, whatever
// pushes, the Context and the topics it is given, and a push written meanwhile changes nothing.
func TestLiveOfAServiceRefreshesOnItsPollOnly(t *testing.T) {
	pushes, uim := startLive(t)
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("usr_1"))

	var renders atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = fwui.Live(w, r, uim.Views(), pushes, cx, []string{"orders:board:main"},
			func(_ context.Context, p *views.Patches) error {
				n := renders.Add(1)
				return p.Outer(templ.Raw(`<div id="board">q` + string(rune('0'+n)) + `</div>`))
			},
			fwui.WithFallbackPoll(40*time.Millisecond),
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
	text := readUntil(resp.Body, `<div id="board">q3</div>`, 15*time.Second)
	cancel()
	for _, want := range []string{`<div id="board">q1</div>`, `<div id="board">q2</div>`, `<div id="board">q3</div>`} {
		if !strings.Contains(text, want) {
			t.Fatalf("the initial render and two polls were expected; missing %s in:\n%s", want, text)
		}
	}
}

func TestLiveWithoutInitialRenderWaitsForThePoll(t *testing.T) {
	pushes, uim := startLive(t)
	cx := fw.ContextFor(fw.MustClientID("acme"))
	var renders atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = fwui.Live(w, r, uim.Views(), pushes, cx, []string{"orders:board:main"},
			func(_ context.Context, p *views.Patches) error {
				renders.Add(1)
				return p.Outer(templ.Raw(`<div id="board">z</div>`))
			},
			fwui.WithoutInitialRender(), fwui.WithFallbackPoll(0), fwui.WithHeartbeat(20*time.Millisecond),
		)
	}))
	t.Cleanup(srv.Close)
	reqCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, _ := http.NewRequestWithContext(reqCtx, http.MethodGet, srv.URL, http.NoBody)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	text := readUntil(resp.Body, ": ping", 15*time.Second)
	cancel()
	if !strings.Contains(text, ": ping") || renders.Load() != 0 {
		t.Fatalf("renders %d, stream:\n%s", renders.Load(), text)
	}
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
	// Read until the heartbeat arrives, with a generous deadline: a fixed sleep raced the 25 ms
	// heartbeat under -race on a loaded machine.
	t.Cleanup(cancel)
	got := make(chan string, 1)
	go func() {
		var seen strings.Builder
		buf := make([]byte, 512)
		for {
			n, err := resp.Body.Read(buf)
			seen.Write(buf[:n])
			if strings.Contains(seen.String(), ": ping\n\n") || err != nil {
				got <- seen.String()
				return
			}
		}
	}()
	select {
	case body := <-got:
		if !strings.Contains(body, ": ping\n\n") {
			t.Fatalf("expected SSE heartbeat comment in body, got:\n%s", body)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no SSE heartbeat within 5s")
	}
	cancel()
	_ = resp.Body.Close()
}
