package fwui

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"

	"seroni.logres.io/go/ui/kit"
	"seroni.logres.io/go/ui/views"
)

// The flash cookie is Secure unless APP_ENV says local or test (and the request is plain HTTP).
func TestFlashCookieIsSecureOutsideLocalAndTest(t *testing.T) {
	for env, secure := range map[string]bool{"production": true, "staging": true, "": true, "local": false, "test": false} {
		saved := map[string]kit.FlashMessageProps{"saved": {Kind: kit.FlashSuccess, Summary: "Saved."}}
		m, err := build(env, slog.New(slog.DiscardHandler), []Option{WithViews(views.WithFlashes(saved))})
		if err != nil {
			t.Fatal(err)
		}
		rec := httptest.NewRecorder()
		if err := m.Views().SetFlash(rec, httptest.NewRequest("GET", "/", http.NoBody), "saved"); err != nil {
			t.Fatal(err)
		}
		if got := rec.Result().Cookies()[0].Secure; got != secure {
			t.Errorf("APP_ENV=%q over plain HTTP: Secure = %v, want %v", env, got, secure)
		}
	}
}

// WithPushGateway (contract section 21 rules 5 and 6): the gateway's origin joins connect-src and
// every document loads fc-push.js; a URL outside the rule fails the build, in every environment.
func TestThePushGatewayIsCheckedWhenTheModuleIsBuilt(t *testing.T) {
	document := func(m *Module) (csp, body string) {
		rec := httptest.NewRecorder()
		if err := m.Views().Page(rec, httptest.NewRequest("GET", "/", http.NoBody), "T", templNothing{}); err != nil {
			t.Fatal(err)
		}
		return rec.Header().Get("Content-Security-Policy"), rec.Body.String()
	}
	for _, env := range []string{"production", "staging", "", "local", "test"} {
		for gateway, origin := range map[string]string{
			"https://platform.example.com/api":      "https://platform.example.com",
			"https://platform.example.com:8443/api": "https://platform.example.com:8443",
			"https://localhost:8443/api":            "https://localhost:8443",
		} {
			m, err := build(env, slog.New(slog.DiscardHandler), []Option{WithPushGateway(gateway)})
			if err != nil {
				t.Fatalf("APP_ENV=%q %s: %v", env, gateway, err)
			}
			csp, body := document(m)
			if m.PushGateway() != gateway || !strings.Contains(csp, "; connect-src 'self' "+origin+"; frame-ancestors") ||
				!strings.Contains(body, `<script type="module" src="`+m.Assets().URL(PushScript)+`">`) {
				t.Errorf("APP_ENV=%q %s: gateway %q, CSP %s", env, gateway, m.PushGateway(), csp)
			}
		}
		// no gateway: nothing changes
		m, err := build(env, slog.New(slog.DiscardHandler), []Option{WithPushGateway("")})
		if err != nil {
			t.Fatal(err)
		}
		if csp, body := document(m); m.PushGateway() != "" || !strings.Contains(csp, "; connect-src 'self'; frame-ancestors") || strings.Contains(body, PushScript) {
			t.Errorf("APP_ENV=%q, no gateway: CSP %s", env, csp)
		}
		for _, bad := range []string{
			"platform.example.com/api", "/api", "https://platform.example.com/api/", "https://platform.example.com/api?x=1",
			"https://*.example.com/api", "https://user@platform.example.com/api", "https://platform.example.com/api; script-src *",
			"wss://platform.example.com/api", "http://", "http://platform.example.com/api/",
		} {
			_, err := build(env, slog.New(slog.DiscardHandler), []Option{WithPushGateway(bad)})
			var se *fw.StartupError
			if !errors.As(err, &se) || len(se.Problems) != 1 || se.Problems[0].Module != ModuleID || !strings.Contains(se.Problems[0].Message, "push gateway") {
				t.Errorf("APP_ENV=%q %q: %v", env, bad, err)
			}
			if err != nil && strings.Contains(err.Error(), bad) && strings.Contains(bad, "@") {
				t.Errorf("the error repeats a URL with user-info: %v", err)
			}
		}
	}
}

// Contract section 21 rules 5 and 6: a plain-http gateway on a loopback host (a platform on the
// developer's own machine) is a gateway in local and test, with its origin in the policy and the
// script loaded. Everywhere else it fails the build.
func TestAPlainHTTPLoopbackGatewayIsTakenInLocalAndTestOnly(t *testing.T) {
	for gateway, origin := range map[string]string{
		"http://localhost:8080/api":               "http://localhost:8080",
		"http://localhost/api":                    "http://localhost",
		"http://127.0.0.1:8080":                   "http://127.0.0.1:8080",
		"http://127.0.0.1:18080/tenants/acme/api": "http://127.0.0.1:18080",
	} {
		for _, env := range []string{"local", "test"} {
			var logged bytes.Buffer
			m, err := build(env, slog.New(slog.NewTextHandler(&logged, nil)), []Option{WithPushGateway(gateway)})
			if err != nil {
				t.Fatalf("APP_ENV=%s %s: %v", env, gateway, err)
			}
			if m.PushGateway() != gateway || !m.pushLoopback || logged.Len() != 0 {
				t.Errorf("APP_ENV=%s %s: gateway %q, loopback %v, log %s", env, gateway, m.PushGateway(), m.pushLoopback, logged.String())
			}
			rec := httptest.NewRecorder()
			if err := m.Views().Page(rec, httptest.NewRequest("GET", "/", http.NoBody), "T", templNothing{}); err != nil {
				t.Fatal(err)
			}
			if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "; connect-src 'self' "+origin+"; frame-ancestors") ||
				!strings.Contains(rec.Body.String(), `<script type="module" src="`+m.Assets().URL(PushScript)+`">`) {
				t.Errorf("APP_ENV=%s %s: CSP %s", env, gateway, csp)
			}
		}
		for _, env := range []string{"production", "staging", ""} {
			_, err := build(env, slog.New(slog.DiscardHandler), []Option{WithPushGateway(gateway)})
			if err == nil || !strings.Contains(err.Error(), "push gateway") || !strings.Contains(err.Error(), "local and test environments only") {
				t.Errorf("APP_ENV=%q %s: %v", env, gateway, err)
			}
		}
	}
	// an https gateway is not a loopback one, in any environment
	m, err := build("local", slog.New(slog.DiscardHandler), []Option{WithPushGateway("https://localhost:8443/api")})
	if err != nil || m.pushLoopback {
		t.Errorf("https://localhost: loopback %v, %v", m != nil && m.pushLoopback, err)
	}
	// [::1] is no gateway anywhere: a page policy cannot name an IPv6 address
	for _, env := range []string{"local", "test", "production", ""} {
		for _, gateway := range []string{"http://[::1]:8080/api", "http://[::1]/api", "https://[::1]:8443/api"} {
			_, err := build(env, slog.New(slog.DiscardHandler), []Option{WithPushGateway(gateway)})
			if err == nil || !strings.Contains(err.Error(), "push gateway") {
				t.Errorf("APP_ENV=%q %s: %v", env, gateway, err)
			}
			if local := env == "local" || env == "test"; err != nil && local != strings.Contains(err.Error(), "write [::1] as localhost") {
				t.Errorf("APP_ENV=%q %s: message %v", env, gateway, err)
			}
		}
	}
}

// A plain-http gateway on any other host cannot be a connect source in any environment. Outside
// local and test it fails the build; in local and test (a platform named inside a container
// network) the module warns once and goes on without a gateway, so pages use the polling bridge.
func TestAPlainHTTPGatewayOnAnotherHostIsNeverUsed(t *testing.T) {
	for _, gateway := range []string{
		"http://platform.example.com/api", "http://platform:8080/api", "http://localhost.example.com/api",
		"http://127.0.0.2:8080/api", "http://0.0.0.0:8080/api", "http://10.0.0.1:8080",
	} {
		for _, env := range []string{"local", "test"} {
			var logged bytes.Buffer
			m, err := build(env, slog.New(slog.NewTextHandler(&logged, nil)), []Option{WithPushGateway(gateway)})
			if err != nil {
				t.Fatalf("APP_ENV=%s %s: %v", env, gateway, err)
			}
			if m.PushGateway() != "" || m.pushLoopback || strings.Count(logged.String(), "level=WARN") != 1 || !strings.Contains(logged.String(), "the push gateway is plain http") {
				t.Errorf("APP_ENV=%s %s: gateway %q, log %s", env, gateway, m.PushGateway(), logged.String())
			}
			rec := httptest.NewRecorder()
			if err := m.Views().Page(rec, httptest.NewRequest("GET", "/", http.NoBody), "T", templNothing{}); err != nil {
				t.Fatal(err)
			}
			if csp := rec.Header().Get("Content-Security-Policy"); !strings.Contains(csp, "; connect-src 'self'; ") || strings.Contains(rec.Body.String(), PushScript) {
				t.Errorf("APP_ENV=%s %s: CSP %s", env, gateway, csp)
			}
		}
		for _, env := range []string{"production", "staging", ""} {
			if _, err := build(env, slog.New(slog.DiscardHandler), []Option{WithPushGateway(gateway)}); err == nil || !strings.Contains(err.Error(), "push gateway") {
				t.Errorf("APP_ENV=%q %s: %v", env, gateway, err)
			}
		}
	}
}

// templNothing is a page's content that renders nothing.
type templNothing struct{}

func (templNothing) Render(context.Context, io.Writer) error { return nil }
