package views_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"testing/fstest"

	"seroni.logres.io/go/ui/assets"
	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/theme"
	"seroni.logres.io/go/ui/views"
)

const appTheme = ":root { --primary: #4f46e5; --radius-md: 6px; }\n.dark { --primary: #818cf8; }\n"

// themeRig is a rig whose assets carry the application's theme and whose views take the given options; the
// client theme's route is mounted where fwui mounts it.
func themeRig(t *testing.T, withShell bool, css string, opts ...views.Option) *rig {
	t.Helper()
	a, err := assets.Load(assets.WithFiles(fstest.MapFS{"app-theme.css": {Data: []byte(css)}}, "app-theme.css"))
	if err != nil {
		t.Fatal(err)
	}
	base := []views.Option{views.WithPlainHTTPCookies()}
	if withShell {
		base = append(base, views.WithShell(shell))
	}
	v, err := views.New(a, append(base, opts...)...)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /orders", func(w http.ResponseWriter, r *http.Request) {
		if err := v.Page(w, r, "Orders", text("<p>orders</p>")); err != nil {
			t.Error(err)
		}
	})
	mux.Handle("GET "+v.ClientThemePath(), v.ClientThemeHandler())
	mux.Handle(a.Prefix(), a.Handler())
	return &rig{t: t, assets: a, views: v, handler: mux}
}

var stylesheetHref = regexp.MustCompile(`<link rel="stylesheet" href="([^"]+)"`)

func stylesheets(body string) []string {
	var out []string
	for _, m := range stylesheetHref.FindAllStringSubmatch(body, -1) {
		out = append(out, strings.ReplaceAll(m[1], "&amp;", "&"))
	}
	return out
}

func TestTheApplicationsThemeIsLinkedAfterTheKitAndServedAsAnAsset(t *testing.T) {
	g := themeRig(t, false, appTheme, views.WithTheme("app-theme.css"))
	links := stylesheets(g.get("/orders").body())
	want := []string{g.assets.URL("kit.css"), g.assets.URL("app-theme.css")}
	if strings.Join(links, " ") != strings.Join(want, " ") {
		t.Fatalf("stylesheets %v, want %v", links, want)
	}
	served := g.get(g.assets.URL("app-theme.css"))
	if served.Code != 200 || served.body() != appTheme || served.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("theme answered %d %q %q", served.Code, served.Header().Get("Cache-Control"), served.body())
	}
}

func TestTheThemeComesBeforeTheFurtherStylesheets(t *testing.T) {
	a, err := assets.Load(assets.WithFiles(fstest.MapFS{
		"app-theme.css": {Data: []byte(appTheme)}, "extra.css": {Data: []byte("p{}")},
	}, "app-theme.css", "extra.css"))
	if err != nil {
		t.Fatal(err)
	}
	v, err := views.New(a, views.WithStylesheets("extra.css"), views.WithTheme("app-theme.css"))
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	if err := v.Page(rec, httptest.NewRequest("GET", "/", http.NoBody), "x", text("x")); err != nil {
		t.Fatal(err)
	}
	links := stylesheets(rec.Body.String())
	want := []string{a.URL("kit.css"), a.URL("app-theme.css"), a.URL("extra.css")}
	if strings.Join(links, " ") != strings.Join(want, " ") {
		t.Fatalf("stylesheets %v, want %v", links, want)
	}
}

func TestAThemeThatFailsTheCheckOrIsNoAssetFailsTheBuild(t *testing.T) {
	a, err := assets.Load(assets.WithFiles(fstest.MapFS{
		"bad.css": {Data: []byte(":root { --primary: #000; }")}, "x.js": {Data: []byte("1")},
	}, "bad.css", "x.js"))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"bad.css", "x.js", "missing.css"} {
		if _, err := views.New(a, views.WithTheme(name)); err == nil {
			t.Errorf("%s: New accepted it", name)
		}
	}
	_, err = views.New(a, views.WithTheme("bad.css"))
	if err == nil || !strings.Contains(err.Error(), "--primary") {
		t.Fatalf("the error does not name the token: %v", err)
	}
}

func TestClientThemeVectors(t *testing.T) {
	b, err := os.ReadFile("../../../conformance/ui-theme/client-themes.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Cases []struct {
			Name  string          `json:"name"`
			Theme json.RawMessage `json:"theme"`
			OK    bool            `json:"ok"`
			CSS   string          `json:"css"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	for _, c := range doc.Cases {
		var ct views.ClientTheme
		if err := json.Unmarshal(c.Theme, &ct); err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		p := ct.Problem()
		if (p == "") != c.OK {
			t.Errorf("%s: accepted=%v, want %v (%s)", c.Name, p == "", c.OK, p)
			continue
		}
		if c.OK {
			got := ""
			if !ct.Tokens.Empty() {
				got = ct.Tokens.CSS()
			}
			if got != c.CSS {
				t.Errorf("%s: css %q, want %q", c.Name, got, c.CSS)
			}
		}
	}
}

// byClient is a source that reads the client from a test header, as an application reads it from the
// request's context; it counts its calls.
type byClient struct {
	themes map[string]views.ClientTheme
	calls  atomic.Int32
	fail   bool
}

func (b *byClient) source(r *http.Request) (views.ClientTheme, error) {
	b.calls.Add(1)
	if b.fail {
		return views.ClientTheme{}, errors.New("database down")
	}
	return b.themes[r.Header.Get("X-Client")], nil
}

var blue = views.ClientTheme{Tokens: theme.Values{
	Root: map[string]string{"--primary": "#1d4ed8", "--radius-md": "6px"},
	Dark: map[string]string{"--primary": "#60a5fa"},
}}

func clientLink(t *testing.T, g *rig, body string) string {
	t.Helper()
	for _, l := range stylesheets(body) {
		if strings.HasPrefix(l, g.views.ClientThemePath()) {
			return l
		}
	}
	return ""
}

func TestAClientsOverrideReachesOnlyThatClientsPages(t *testing.T) {
	src := &byClient{themes: map[string]views.ClientTheme{
		"c1": blue,
		"c2": {Tokens: theme.Values{Root: map[string]string{"--radius-md": "0"}}},
	}}
	var reported []error
	g := themeRig(t, false, appTheme, views.WithTheme("app-theme.css"),
		views.WithClientTheme(src.source, func(_ *http.Request, err error) { reported = append(reported, err) }))

	one := g.get("/orders", "X-Client", "c1").body()
	link := clientLink(t, g, one)
	if link == "" {
		t.Fatal("no client stylesheet for c1")
	}
	links := stylesheets(one)
	if len(links) != 3 || links[2] != link || links[1] != g.assets.URL("app-theme.css") {
		t.Fatalf("the client stylesheet must come last, after the theme: %v", links)
	}
	css := g.get(link, "X-Client", "c1")
	if css.Code != 200 || css.body() != blue.Tokens.CSS() || css.Header().Get("Content-Type") != "text/css; charset=utf-8" {
		t.Fatalf("c1's stylesheet: %d %q", css.Code, css.body())
	}
	if css.Header().Get("Cache-Control") != "private, max-age=31536000, immutable" {
		t.Fatalf("cache %q", css.Header().Get("Cache-Control"))
	}

	// Another client asking for c1's URL gets its own values, never c1's, and not as that version.
	other := g.get(link, "X-Client", "c2")
	if strings.Contains(other.body(), "#1d4ed8") || other.Header().Get("Cache-Control") != "private, no-cache" {
		t.Fatalf("c2 got %q with %q", other.body(), other.Header().Get("Cache-Control"))
	}
	if two := clientLink(t, g, g.get("/orders", "X-Client", "c2").body()); two == "" || two == link {
		t.Fatalf("c2's link %q, c1's %q", two, link)
	}
	// A client without an override has no link, and its stylesheet route answers 404.
	if l := clientLink(t, g, g.get("/orders", "X-Client", "c3").body()); l != "" {
		t.Fatalf("c3 has a link: %s", l)
	}
	if got := g.get(link, "X-Client", "c3"); got.Code != 404 {
		t.Fatalf("c3's stylesheet answered %d", got.Code)
	}
	if len(reported) != 0 {
		t.Fatalf("reported %v", reported)
	}
}

func TestTheClientStylesheetAnswersNotModifiedAndAnOldVersionIsNotCachedForAYear(t *testing.T) {
	src := &byClient{themes: map[string]views.ClientTheme{"c1": blue}}
	g := themeRig(t, false, appTheme, views.WithClientTheme(src.source, nil))
	link := clientLink(t, g, g.get("/orders", "X-Client", "c1").body())
	first := g.get(link, "X-Client", "c1")
	again := g.get(link, "X-Client", "c1", "If-None-Match", first.Header().Get("ETag"))
	if again.Code != 304 || again.body() != "" {
		t.Fatalf("If-None-Match answered %d", again.Code)
	}
	old := g.get(g.views.ClientThemePath()+"?v=000000000000", "X-Client", "c1")
	if old.Code != 200 || old.Header().Get("Cache-Control") != "private, no-cache" {
		t.Fatalf("an old version answered %d %q", old.Code, old.Header().Get("Cache-Control"))
	}
}

func TestARefusedOverrideIsDroppedWholeAndReported(t *testing.T) {
	bad := views.ClientTheme{
		Tokens: theme.Values{Root: map[string]string{"--primary": "#fff;}body{display:none", "--radius-md": "6px"}},
		Brand:  kit.Brand{Name: "Bad", LogoURL: "/logo.png"},
	}
	src := &byClient{themes: map[string]views.ClientTheme{"c1": bad}}
	var reported []error
	g := themeRig(t, true, appTheme, views.WithClientTheme(src.source, func(_ *http.Request, err error) { reported = append(reported, err) }))
	page := g.get("/orders", "X-Client", "c1")
	if page.Code != 200 || clientLink(t, g, page.body()) != "" || strings.Contains(page.body(), "/logo.png") {
		t.Fatalf("a refused override reached the page (%d)", page.Code)
	}
	if len(reported) != 1 || strings.Contains(reported[0].Error(), "display:none") {
		t.Fatalf("reported %v", reported)
	}
	if got := g.get(g.views.ClientThemePath(), "X-Client", "c1"); got.Code != 404 || strings.Contains(got.body(), "display") {
		t.Fatalf("the refused stylesheet answered %d %q", got.Code, got.body())
	}
}

func TestAFailingSourceLeavesThePageAndMakesTheStylesheetUnavailable(t *testing.T) {
	src := &byClient{fail: true}
	var reported int
	g := themeRig(t, false, appTheme, views.WithClientTheme(src.source, func(*http.Request, error) { reported++ }))
	page := g.get("/orders", "X-Client", "c1")
	if page.Code != 200 || clientLink(t, g, page.body()) != "" || reported != 1 {
		t.Fatalf("page %d, reported %d", page.Code, reported)
	}
	css := g.get(g.views.ClientThemePath(), "X-Client", "c1")
	if css.Code != 503 || css.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("stylesheet %d %q", css.Code, css.Header().Get("Cache-Control"))
	}
}

func TestNothingIsAddedWhenTheOverrideIsUnused(t *testing.T) {
	plain := newRig(t, true).get("/orders").body()
	// A source that gives no override leaves the document byte for byte as it is without the option.
	src := &byClient{themes: map[string]views.ClientTheme{}}
	with := newRig(t, true, views.WithClientTheme(src.source, nil)).get("/orders").body()
	if with != plain {
		t.Fatal("a client without an override changed the document")
	}
	if src.calls.Load() != 1 {
		t.Fatalf("the source was called %d times for one document", src.calls.Load())
	}
	// Without the option the stylesheet route has nothing to serve.
	v, err := views.New(loadAssets(t))
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	v.ClientThemeHandler().ServeHTTP(rec, httptest.NewRequest("GET", v.ClientThemePath(), http.NoBody))
	if rec.Code != 404 {
		t.Fatalf("answered %d", rec.Code)
	}
}

func TestAClientsBrandFillsTheKitsShellUnlessTheShellHasOne(t *testing.T) {
	branded := views.ClientTheme{Brand: kit.Brand{Name: "Client One", LogoURL: "/brand/c1.png", LogoHeight: 28}}
	src := &byClient{themes: map[string]views.ClientTheme{"c1": branded}}
	g := themeRig(t, true, appTheme, views.WithClientTheme(src.source, nil))
	body := g.get("/orders", "X-Client", "c1").body()
	if !strings.Contains(body, `src="/brand/c1.png"`) || !strings.Contains(body, `alt="Client One"`) {
		t.Fatal("the client's logo is not in the shell")
	}
	if clientLink(t, g, body) != "" {
		t.Fatal("a brand without tokens linked a stylesheet")
	}
	own := func(r *http.Request) kit.AppShellProps {
		p := shell(r)
		p.Brand = kit.Brand{Name: "Application", LogoURL: "/app.png"}
		return p
	}
	g2 := themeRig(t, false, appTheme, views.WithShell(own), views.WithClientTheme(src.source, nil))
	body2 := g2.get("/orders", "X-Client", "c1").body()
	if strings.Contains(body2, "/brand/c1.png") || !strings.Contains(body2, `src="/app.png"`) {
		t.Fatal("the shell's own brand must win")
	}
}
