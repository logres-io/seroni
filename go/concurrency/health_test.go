package concurrency_test

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"seroni.logres.io/go/concurrency"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

// Contract section 2.5: the framework's health endpoints are never limited. The server registers
// them on its own route table, whose literal paths bypass the application's global middleware.
func TestHealthEndpointsAnswerWhileTheGlobalLimiterIsFull(t *testing.T) {
	limiter, err := concurrency.New("api", concurrency.Policy{MaxConcurrent: 1, MaxQueued: concurrency.NoQueue})
	if err != nil {
		t.Fatal(err)
	}
	limit, err := concurrency.Middleware(limiter)
	if err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	app := fw.New("concurrency-test", fw.WithEnvironment(map[string]string{"APP_ENV": "test", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "0"}),
		fw.WithConfigDir(t.TempDir()), fw.WithOutput(io.Discard, io.Discard), fw.WithLogger(slog.New(slog.DiscardHandler)))
	web := httpfw.Declare(app)
	var srv *httpfw.Server
	run, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		rt := httpfw.NewRoutes("test")
		rt.Use(limit)
		rt.Handle("GET /slow", func(w http.ResponseWriter, _ *http.Request) error {
			close(entered)
			<-release
			httpfw.Text(w, 200, "ok")
			return nil
		})
		s, err := httpfw.NewServer(b, web, []*httpfw.Routes{rt})
		srv = s
		return s, err
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	t.Cleanup(func() { close(release) })
	if srv == nil {
		t.Fatal("the server was not built")
	}
	base := fmt.Sprintf("http://127.0.0.1:%d", srv.Port())

	slow := make(chan int, 1)
	go func() { slow <- get(t.Context(), base+"/slow") }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("the slow route never ran")
	}
	if got := get(t.Context(), base+"/slow"); got != 503 {
		t.Fatalf("with the limiter full, /slow answered %d, want 503", got)
	}
	for _, path := range []string{"/health/live", "/health/ready"} {
		if got := get(t.Context(), base+path); got != 200 {
			t.Errorf("%s answered %d with the limiter full, want 200", path, got)
		}
	}
}

func get(ctx context.Context, url string) int {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return -1
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return -1
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, res.Body)
	return res.StatusCode
}
