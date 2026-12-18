package httpfw_test

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

func TestDeclaredAddRoutesCollectsAndDeduplicatesTables(t *testing.T) {
	t.Parallel()
	app := fw.New("demo", fw.WithEnvironment(map[string]string{"APP_ENV": "test", "HTTP_PORT": "0"}),
		fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	web := httpfw.Declare(app)

	r1 := httpfw.NewRoutes("one")
	r1.Handle("GET /ping", func(w http.ResponseWriter, _ *http.Request) error {
		return httpfw.JSON(w, http.StatusOK, map[string]string{"ok": "1"})
	})
	r2 := httpfw.NewRoutes("two")
	r2.Handle("GET /pong", func(w http.ResponseWriter, _ *http.Request) error {
		return httpfw.JSON(w, http.StatusOK, map[string]string{"ok": "2"})
	})

	web.AddRoutes(nil, r1, r1)
	if len(web.Routes()) != 1 {
		t.Fatalf("len(web.Routes()) = %d, want 1", len(web.Routes()))
	}

	var srv *httpfw.Server
	running, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		var buildErr error
		// Pass r1 again alongside r2 to verify NewServer deduplicates collected + explicit tables.
		srv, buildErr = httpfw.NewServer(b, web, []*httpfw.Routes{r1, r2})
		return srv, buildErr
	})
	if err != nil {
		t.Fatal(err)
	}
	if srv == nil {
		t.Fatal("nil server")
	}
	t.Cleanup(func() { _ = running.Shutdown() })

	for _, path := range []string{"/ping", "/pong"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s = %d, want 200", path, rec.Code)
		}
	}
}

func TestHTTPErrorSpecCreatesMatchingErrorAndOperation(t *testing.T) {
	t.Parallel()
	badCursor := httpfw.NewErrorSpec(http.StatusBadRequest, "BAD_CURSOR", "the cursor is not valid")
	status, code, summary := badCursor.ErrorSpec()
	if status != http.StatusBadRequest || code != "BAD_CURSOR" || summary != "the cursor is not valid" {
		t.Fatalf("ErrorSpec() = (%d, %q, %q)", status, code, summary)
	}
	if err := badCursor.New(); err.Status() != http.StatusBadRequest || err.Code() != "BAD_CURSOR" || err.Message() != "the cursor is not valid" {
		t.Fatalf("badCursor.New() = %+v", err)
	}
	if err := badCursor.WithMessage("bad"); err.Message() != "bad" || err.Code() != "BAD_CURSOR" {
		t.Fatalf("badCursor.WithMessage() = %+v", err)
	}
	op := httpfw.Get[httpfw.NoBody]("/items").ID("listItems").Tag("items").ErrorSpec(badCursor).Build()
	if op.ID() != "listItems" {
		t.Fatalf("op.ID() = %q", op.ID())
	}
}

func TestRoutesDeclarationCommandListsOperations(t *testing.T) {
	t.Parallel()
	var stdout, stderr bytes.Buffer
	app := fw.New("demo", fw.WithOutput(&stdout, &stderr))
	web := httpfw.Declare(app)
	web.Operations(
		httpfw.Get[httpfw.NoBody]("/api/items").ID("listItems").Tag("items").Permission(fw.MustPermission("demo:core:item:read")).Build(),
		httpfw.PostNoBody[httpfw.NoBody]("/api/admin/rebuild").ID("rebuild").Tag("admin").Permission(fw.MustPermission("demo:admin:sys:run")).OperatorsOnly().Build(),
	)
	if code := app.Launch(t.Context(), []string{"routes"}, func(context.Context, *fw.Boot) (fw.Serve, error) {
		t.Fatal("build must not run for declaration-phase command routes")
		return nil, nil
	}); code != 0 {
		t.Fatalf("routes exit = %d, stderr = %s", code, stderr.String())
	}
	out := stdout.String()
	for _, want := range []string{"/api/items", "listItems", "demo:core:item:read", "/api/admin/rebuild", "true"} {
		if !strings.Contains(out, want) {
			t.Errorf("routes output missing %q:\n%s", want, out)
		}
	}
}

// A service ignores push.max-streams (it hosts no stream), so the HTTP server does not read it: a
// connection limit below it starts.
func TestMaxConnectionsIsNotCheckedAgainstPushMaxStreams(t *testing.T) {
	t.Parallel()
	app := fw.New("demo", fw.WithEnvironment(map[string]string{
		"APP_ENV":              "test",
		"HTTP_PORT":            "0",
		"HTTP_MAX_CONNECTIONS": "10",
		"PUSH_MAX_STREAMS":     "50",
	}), fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	web := httpfw.Declare(app)
	_ = config.Declare(app.Module("push-stub"), config.Int("push.max-streams", "max push streams").WithDefault(100))

	run, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		return httpfw.NewServer(b, web, nil)
	})
	if err != nil {
		t.Fatalf("a connection limit below push.max-streams was refused: %v", err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
}
