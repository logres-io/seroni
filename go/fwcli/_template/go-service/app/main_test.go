package app_test

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"

	"example.com/sample/service/app"
)

// TestMain starts the embedded PostgreSQL once for the package; each test gets a database of its own.
func TestMain(m *testing.M) { fwtest.Main(m) }

var start = time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC)

// site is the whole service listening on a free port, on a database of the test's own.
type site struct {
	t     *testing.T
	base  string
	clock *fwtest.Clock
	built app.Built
}

// startSite starts the service as `serve` would; env adds or overrides settings.
func startSite(t *testing.T, env map[string]string) *site {
	t.Helper()
	port, err := fwtest.FreePort()
	if err != nil {
		t.Fatal(err)
	}
	origin := fmt.Sprintf("http://127.0.0.1:%d", port)
	all := map[string]string{
		"APP_ENV":                          "test", // auth's Testing() signs people in only under test
		"DATABASE_INSTANCES_MAIN_URL":      fwtest.NewDatabase(t).URL,
		"DATABASE_INSTANCES_MAIN_USERNAME": "postgres",
		"DATABASE_INSTANCES_MAIN_PASSWORD": "postgres",
		"HTTP_HOST":                        "127.0.0.1",
		"HTTP_PORT":                        fmt.Sprint(port),
		"AUTH_ISSUER":                      "http://127.0.0.1:9", // never contacted: tests sign in with Testing()
		"AUTH_CLIENT_ID":                   "sample-app-test",
		"AUTH_PUBLIC_BASE_URL":             origin,
	}
	maps.Copy(all, env)
	s := &site{t: t, base: origin, clock: fwtest.NewClock(start)}
	a := app.NewApp(fw.WithEnvironment(all), fw.WithConfigDir(committedConfig(t)), fw.WithClock(s.clock), fw.WithOutput(io.Discard, io.Discard))
	run, err := a.Start(t.Context(), app.Build(app.Declare(a), app.Deps{Served: func(b app.Built) { s.built = b }}))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	return s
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

// person signs a person of a client in through the real session store, holding the platform roles
// given, and returns the Cookie header.
func (s *site) person(client string, roles ...string) string {
	s.t.Helper()
	tst, err := s.built.Auth.Testing()
	if err != nil {
		s.t.Fatal(err)
	}
	c, err := tst.Cookie(s.t.Context(), auth.ClientUser("usr_"+client, "clt_"+client, client, roles...))
	if err != nil {
		s.t.Fatal(err)
	}
	return c
}

type answer struct {
	status int
	header http.Header
	body   string
}

func (a answer) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(a.body), &m); err != nil {
		t.Fatalf("not a JSON object: %s", a.body)
	}
	return m
}

// noRedirects answers a redirect instead of following it.
var noRedirects = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (s *site) call(method, path, body string, headers ...string) answer {
	s.t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req, err := http.NewRequestWithContext(s.t.Context(), method, s.base+path, rd)
	if err != nil {
		s.t.Fatal(err)
	}
	for i := 0; i+1 < len(headers); i += 2 {
		req.Header.Set(headers[i], headers[i+1])
	}
	res, err := noRedirects.Do(req)
	if err != nil {
		s.t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	b, _ := io.ReadAll(res.Body)
	return answer{res.StatusCode, res.Header, string(b)}
}

// getJSON is a JSON call; page is a browser's navigation; the writes say they are same-origin, as a
// browser does, or the sessions' CSRF check refuses them.
func (s *site) getJSON(path, cookie string) answer {
	return s.call("GET", path, "", "Cookie", cookie, "Accept", "application/json", "Sec-Fetch-Mode", "cors")
}

func (s *site) postJSON(path, cookie, body string) answer {
	return s.call("POST", path, body, "Cookie", cookie, "Sec-Fetch-Site", "same-origin", "Content-Type", "application/json")
}

func (s *site) page(path, cookie string) answer {
	return s.call("GET", path, "", "Cookie", cookie, "Accept", "text/html", "Sec-Fetch-Mode", "navigate")
}

func (s *site) postForm(path, cookie, form string) answer {
	return s.call("POST", path, form, "Cookie", cookie, "Sec-Fetch-Site", "same-origin", "Content-Type", "application/x-www-form-urlencoded")
}
