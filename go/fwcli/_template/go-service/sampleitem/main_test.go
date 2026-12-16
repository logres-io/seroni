package sampleitem_test

import (
	"context"
	"io"
	"maps"
	"os"
	"path/filepath"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"

	"example.com/sample/service/app"
)

// TestMain starts the embedded PostgreSQL once for the package; each test gets a database of its own
// cloned from a template (fwtest.NewDatabase). No Docker, and never the port of a running logres.
func TestMain(m *testing.M) { fwtest.Main(m) }

var (
	start = time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)
	acme  = fw.MustClientID("acme")
	other = fw.MustClientID("other")
)

// rig is the service started on a database of the test's own, with a clock the test moves.
type rig struct {
	t     *testing.T
	ctx   context.Context
	clock *fwtest.Clock
	built app.Built
}

// startService starts the whole service, as `serve` would, on a fresh database: the use cases are
// built by the real build function, with the platform off.
func startService(t *testing.T, env map[string]string) *rig {
	t.Helper()
	r := &rig{t: t, ctx: t.Context(), clock: fwtest.NewClock(start)}
	all := map[string]string{
		"APP_ENV":                          "test",
		"DATABASE_INSTANCES_MAIN_URL":      fwtest.NewDatabase(t).URL,
		"DATABASE_INSTANCES_MAIN_USERNAME": "postgres",
		"DATABASE_INSTANCES_MAIN_PASSWORD": "postgres",
		"HTTP_HOST":                        "127.0.0.1",
		"HTTP_PORT":                        "0",
		"AUTH_ISSUER":                      "http://127.0.0.1:9", // never contacted: no test signs in through it
		"AUTH_CLIENT_ID":                   "sample-app-test",
		"AUTH_PUBLIC_BASE_URL":             "http://127.0.0.1:18091",
	}
	maps.Copy(all, env)
	a := app.NewApp(fw.WithEnvironment(all), fw.WithConfigDir(committedConfig(t)), fw.WithClock(r.clock), fw.WithOutput(io.Discard, io.Discard))
	run, err := a.Start(t.Context(), app.Build(app.Declare(a), app.Deps{Served: func(b app.Built) { r.built = b }}))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return r
}

// committedConfig is a directory holding only the committed config/application.yaml, so a test never
// reads a developer's config/secrets.local.yaml (read when APP_ENV is test) or application-local.yaml.
func committedConfig(t *testing.T) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "config", "application.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "application.yaml"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func (r *rig) query(sql string, args ...any) string {
	r.t.Helper()
	var s string
	if err := r.built.DB.Pool().QueryRow(r.ctx, sql, args...).Scan(&s); err != nil {
		r.t.Fatalf("%s: %v", sql, err)
	}
	return s
}

func (r *rig) count(sql string, args ...any) int {
	r.t.Helper()
	var n int
	if err := r.built.DB.Pool().QueryRow(r.ctx, sql, args...).Scan(&n); err != nil {
		r.t.Fatalf("%s: %v", sql, err)
	}
	return n
}
