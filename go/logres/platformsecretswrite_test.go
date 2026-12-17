package logres_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/logres/fakeplatform"
	"seroni.logres.io/go/protect"
	"seroni.logres.io/go/secrets"
)

const setPath = "/api/config/orders/secrets/ftp-password"

func (r *secretsRig) sets() []fakeplatform.Recorded {
	var out []fakeplatform.Recorded
	for _, rec := range r.platform.Requests() {
		if rec.Method == "PUT" {
			out = append(out, rec)
		}
	}
	return out
}

func TestTheDriverSetsASecretAtTheClientsScopeAndDropsItsCachedValue(t *testing.T) {
	t.Parallel()
	r := mustSecrets(t, defaultStore)
	if ok, err := r.resolver.Writable(ftpRef); err != nil || !ok {
		t.Fatalf("the platform store is not writable: %v %v", ok, err)
	}
	r.answer(200, revealOf("old-value"))
	if got, err := r.require(acmeCode); err != nil || got != "old-value" {
		t.Fatalf("%q %v", got, err)
	}
	r.platform.RespondTo("PUT", setPath, 200,
		`{"section":"secrets","property":"ftp-password","clientId":"clt_0ACME","valueType":"SECRET","value":"***"}`)
	if err := r.resolver.Put(t.Context(), acmeCode, ftpRef, config.NewSecret(secretValue)); err != nil {
		t.Fatal(err)
	}
	calls := r.sets()
	if len(calls) != 1 || calls[0].Path != setPath || calls[0].Query != "clientId=acme" ||
		!strings.HasPrefix(calls[0].Header.Get("Authorization"), "Bearer ") || calls[0].Header.Get("X-On-Behalf-Of") != "" {
		t.Fatalf("calls %+v", calls)
	}
	// a SECRET, so that the reveal call reads it back and no ordinary read shows it
	if body := calls[0].JSON(); body["value"] != secretValue || body["valueType"] != "SECRET" || len(body) != 2 {
		t.Fatalf("body keys %d, valueType %v", len(body), body["valueType"])
	}
	// the cached value went with the write: the next lookup asks the platform
	r.answer(200, revealOf(secretValue))
	before := len(r.reveals())
	if got, err := r.require(acmeCode); err != nil || got != secretValue {
		t.Fatalf("after the write: %v", err)
	}
	if len(r.reveals()) != before+1 {
		t.Fatal("the cached value was served after the write")
	}
	if strings.Contains(r.logs.String(), secretValue) {
		t.Fatal("the value is in the log")
	}
}

func TestASetThatFailsIsAStoreErrorWithoutTheValue(t *testing.T) {
	t.Parallel()
	r := mustSecrets(t, defaultStore)
	for _, c := range []struct {
		status int
		body   string
		want   string
	}{
		{403, `{"error":"FORBIDDEN"}`, "not authorised to set it"},
		{404, `{"error":"Client_NOT_FOUND"}`, "could not be stored"},
		{400, `{"error":"SECRET_VALUE_MASKED","message":"` + secretValue + `"}`, "could not be stored"},
		{500, `{"error":"INTERNAL","message":"` + secretValue + `"}`, "could not be stored"},
		{502, `<html>` + secretValue + `</html>`, "could not be stored"},
	} {
		r.platform.RespondTo("PUT", setPath, c.status, c.body)
		err := r.resolver.Put(t.Context(), acmeID, ftpRef, config.NewSecret(secretValue))
		if err == nil {
			t.Errorf("%d: the write succeeded", c.status)
			continue
		}
		se, ok := errors.AsType[*secrets.StoreError](err)
		if !ok || !strings.Contains(se.Error(), c.want) || !strings.Contains(se.Error(), "secret 'ftp-password' of client 'clt_0ACME'") {
			t.Errorf("%d: %v", c.status, err)
			continue
		}
		if strings.Contains(err.Error(), secretValue) {
			t.Errorf("%d: the value is in the error", c.status)
		}
	}
	// a client the platform cannot name is refused without a call
	before := len(r.sets())
	err := r.resolver.Put(t.Context(), fw.MustClientID("a.b"), ftpRef, config.NewSecret(secretValue))
	if _, ok := errors.AsType[*secrets.StoreError](err); !ok || len(r.sets()) != before {
		t.Fatalf("a client that is not a platform client: %v", err)
	}
	if strings.Contains(r.logs.String(), secretValue) {
		t.Fatal("the value is in the log")
	}
}

// platformConfig is the platform's per-client secrets of one section, served by the fake: reveal
// answers 404 Config_NOT_FOUND for a property that was never set, and set stores.
type platformConfig struct {
	mu     sync.Mutex
	values map[string]string // "property?client"
}

func servePlatformConfig(p *fakeplatform.Platform) *platformConfig {
	c := &platformConfig{values: map[string]string{}}
	key := func(rec fakeplatform.Recorded, property string) string {
		q, _ := url.ParseQuery(rec.Query)
		return property + "?" + q.Get("clientId")
	}
	p.RouteMatching("GET", `/api/config/orders/secrets/[a-z0-9-]+/secret`, func(rec fakeplatform.Recorded) fakeplatform.Reply {
		property := strings.Split(rec.Path, "/")[5]
		c.mu.Lock()
		defer c.mu.Unlock()
		v, ok := c.values[key(rec, property)]
		if !ok {
			return fakeplatform.Reply{Status: 404, Body: `{"error":"Config_NOT_FOUND"}`}
		}
		return fakeplatform.Reply{Status: 200, Body: fmt.Sprintf(`{"section":"secrets","property":%q,"value":%q,"updatedAt":"2026-12-03T10:00:00Z"}`, property, v)}
	})
	p.RouteMatching("PUT", `/api/config/orders/secrets/[a-z0-9-]+`, func(rec fakeplatform.Recorded) fakeplatform.Reply {
		property := strings.Split(rec.Path, "/")[5]
		value, _ := rec.JSON()["value"].(string)
		c.mu.Lock()
		defer c.mu.Unlock()
		c.values[key(rec, property)] = value
		return fakeplatform.Reply{Status: 200, Body: fmt.Sprintf(`{"section":"secrets","property":%q,"valueType":"SECRET","value":"***"}`, property)}
	})
	return c
}

func (c *platformConfig) value(property, client string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.values[property+"?"+client]
}

var identityNumber = protect.NewField("customer.identity-number")

// TestProtectedFieldsKeepTheirKeysOnThePlatform runs the data-protection module over the platform
// driver: the first protected write of a client stores its key ring as a per-client secret of the
// application, and destroying the key leaves the marker there (data-protection contract sections 7
// and 8).
func TestProtectedFieldsKeepTheirKeysOnThePlatform(t *testing.T) {
	t.Parallel()
	p := fakeplatform.Start()
	t.Cleanup(p.Close)
	held := servePlatformConfig(p)
	clock := fwtest.NewClock(time.Date(2026, 12, 3, 10, 15, 30, 0, time.UTC))
	logs := &lockedBuffer{}
	app := fw.New("orders", fw.WithConfigDir(t.TempDir()), fw.WithOutput(io.Discard, io.Discard), fw.WithClock(clock),
		fw.WithLogger(slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))),
		fw.WithEnvironment(map[string]string{
			"APP_ENV": "test", "FLOWCATALYST_BASE_URL": p.BaseURL(), "FLOWCATALYST_APPLICATION": "orders",
			"FLOWCATALYST_CLIENT_ID": fakeplatform.ClientID, "FLOWCATALYST_CLIENT_SECRET": fakeplatform.ClientSecret,
		}))
	fcd := logres.Declare(app)
	sd := secrets.Declare(app)
	ld := locks.Declare(app)
	pd := protect.Declare(app, identityNumber)
	var protector *protect.Protector
	run, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		fc, err := logres.Build(ctx, b, fcd)
		if err != nil {
			return nil, err
		}
		resolver, err := secrets.Build(ctx, b, sd, secrets.WithStore("platform", logres.PlatformSecrets(fc.Client())))
		if err != nil {
			return nil, err
		}
		all, err := locks.Build(ctx, b, ld, locks.WithStore("main", locks.Memory()))
		if err != nil {
			return nil, err
		}
		lock, _ := all.Default()
		protector, err = protect.Build(ctx, b, pd, resolver, protect.WithLock(lock))
		return nil, err
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = run.Shutdown() })
	if protector == nil {
		t.Fatal("the module was not built")
	}
	ctx, cx := t.Context(), fw.ContextFor(acmeCode)
	const number = "8001015009087"

	sealed, err := protector.Seal(ctx, cx, identityNumber, protect.NewValue(number))
	if err != nil {
		t.Fatal(err)
	}
	ring := held.value("data-key", "acme")
	kid, material, ok := strings.Cut(ring, ":")
	if !ok || !strings.HasPrefix(sealed, "fwp1."+kid+".") || len(material) != 43 {
		t.Fatalf("the platform holds a ring of kid %q for a text %q", kid, sealed[:10])
	}
	// reveal (none), reveal again under the lock (none), set, reveal (the ring): one set
	configCalls := func() string {
		var calls []string
		for _, rec := range p.Requests() {
			if strings.HasPrefix(rec.Path, "/api/config/") {
				calls = append(calls, rec.Method)
			}
		}
		return strings.Join(calls, " ")
	}
	if got := configCalls(); got != "GET GET PUT GET" {
		t.Fatalf("calls to the platform: %s", got)
	}
	opening, err := protector.Open(ctx, cx, identityNumber, sealed)
	if o, ok := opening.(protect.Opened); err != nil || !ok || o.Value.Reveal() != number {
		t.Fatalf("open: %T %v", opening, err)
	}
	// a later write and the open work with the cached ring: no further call
	if _, err := protector.Seal(ctx, cx, identityNumber, protect.NewValue(number)); err != nil {
		t.Fatal(err)
	}
	if got := configCalls(); got != "GET GET PUT GET" {
		t.Fatalf("calls to the platform after a second write: %s", got)
	}

	destroyed, err := protector.Destroy(ctx, cx)
	if err != nil {
		t.Fatal(err)
	}
	if got := held.value("data-key", "acme"); got != "erased:2026-12-03T10:15:30Z" || !destroyed.At.Equal(clock.Now()) {
		t.Fatalf("the platform holds %q", got)
	}
	opening, err = protector.Open(ctx, cx, identityNumber, sealed)
	if _, erased := opening.(protect.Erased); err != nil || !erased {
		t.Fatalf("open after the key was destroyed: %T %v", opening, err)
	}
	if _, err := protector.Seal(ctx, cx, identityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrErased) {
		t.Fatalf("seal after the key was destroyed: %v", err)
	}
	// the platform is down: unavailable, and no key is made for a client that has none
	p.RespondTo("GET", "/api/config/orders/secrets/data-key/secret", 503, `{"error":"UNAVAILABLE"}`)
	if _, err := protector.Seal(ctx, fw.ContextFor(fw.MustClientID("globex")), identityNumber, protect.NewValue(number)); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("seal while the platform is down: %v", err)
	}
	if held.value("data-key", "globex") != "" {
		t.Fatal("a key was made while the platform could not be read")
	}
	if text := logs.String(); strings.Contains(text, material) || strings.Contains(text, number) {
		t.Fatal("key material or a plaintext is in the log")
	}
}
