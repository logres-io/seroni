package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
)

func TestParseServeNeedsAnExplicitPortAndRefusesTheDevelopmentPorts(t *testing.T) {
	for _, tc := range []struct {
		args []string
		port int
		ok   bool
	}{
		{[]string{"serve", "--port", "4711"}, 4711, true},
		{[]string{"serve", "--port=4711"}, 4711, true},
		{[]string{"serve"}, 0, false},
		{nil, 0, false},
		{[]string{"serve", "--port", "x"}, 0, false},
		{[]string{"serve", "--port", "0"}, 0, false},
		{[]string{"serve", "--port", "8080"}, 0, false},
		{[]string{"serve", "--port", "15432"}, 0, false},
		{[]string{"run", "--port", "4711"}, 0, false},
	} {
		port, err := parseServe(tc.args)
		if (err == nil) != tc.ok || port != tc.port {
			t.Errorf("parseServe(%v) = %d, %v; want %d, ok=%v", tc.args, port, err, tc.port, tc.ok)
		}
	}
}

// The admin pages are mounted: the index goes to the first section, about and configuration render
// in the admin shell, and the demo's own section is listed beside them.
func TestTheAdminPagesAreMounted(t *testing.T) {
	app := fw.New("orders-demo-templ", fw.WithEnvironment(map[string]string{"APP_ENV": "test", "HTTP_HOST": "127.0.0.1", "HTTP_PORT": "0"}),
		fw.WithConfigDir(t.TempDir()), fw.WithOutput(io.Discard, io.Discard))
	var handler http.Handler
	start := build(app)
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		s, err := start(ctx, b)
		if srv, ok := s.(*httpfw.Server); ok {
			handler = srv.Handler()
		}
		return s, err
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	get := func(target string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, http.NoBody))
		return rec
	}
	if rec := get("/admin"); rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != "/admin/about" {
		t.Fatalf("GET /admin: %d %q", rec.Code, rec.Header().Get("Location"))
	}
	for target, want := range map[string]string{
		"/admin/about":  `id="admin-about"`,
		"/admin/config": "app.health.timeout",
		"/admin/orders": `id="orders-admin-counts"`,
	} {
		rec := get(target)
		body := rec.Body.String()
		if rec.Code != http.StatusOK || !strings.Contains(body, want) || !strings.Contains(body, `href="/admin/orders"`) || !strings.Contains(body, `href="/orders"`) {
			t.Errorf("GET %s: %d, lacks %q or the admin navigation\n%s", target, rec.Code, want, body)
		}
	}
	if rec := get("/orders"); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `href="/admin"`) {
		t.Errorf("the orders page has no link to the admin pages: %d", rec.Code)
	}
}
