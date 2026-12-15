package objectroutes_test

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/objectstore/objectroutes"
)

// other is a driver whose signed URLs are not application routes, as the s3 driver's are not.
type other struct{ objectstore.Store }

// start builds the stores and the dispatcher of the signed routes.
func start(t *testing.T, opts ...objectstore.BuildOption) (*objectstore.Stores, http.Handler) {
	t.Helper()
	app := fw.New("objectroutes-test", fw.WithEnvironment(map[string]string{
		"APP_ENV": "test", "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": "http://app.example.test",
	}), fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	d := objectstore.Declare(app)
	var stores *objectstore.Stores
	var handler http.Handler
	r, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		if stores, err = objectstore.Build(ctx, b, d, opts...); err != nil {
			return nil, err
		}
		handler, err = httpfw.Compile([]*httpfw.Routes{objectroutes.New(stores)})
		return nil, err
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Shutdown() })
	if stores == nil || handler == nil {
		t.Fatal("the application started without building the routes")
	}
	return stores, handler
}

func get(h http.Handler, target string) (int, string) {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
	body, _ := io.ReadAll(rec.Result().Body)
	return rec.Code, string(body)
}

func TestTheRoutesServeOnlyStoresWhoseURLsAreApplicationRoutes(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	stores, h := start(t,
		objectstore.WithStore("local", objectstore.Memory()),
		objectstore.WithStore("remote", func(ctx context.Context, b *fw.Boot, name string) (objectstore.Store, error) {
			s, err := objectstore.Memory()(ctx, b, name)
			return other{s}, err
		}),
		objectstore.DefaultStore("local"))
	local, err := stores.Get("local")
	if err != nil {
		t.Fatal(err)
	}
	remote, err := stores.Get("remote")
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []objectstore.Store{local, remote} {
		if err := s.Put(ctx, "a", []byte("value")); err != nil {
			t.Fatal(err)
		}
	}
	u, err := objectstore.ReadURL(ctx, local, "a", objectstore.ReadURLOptions{})
	if err != nil {
		t.Fatal(err)
	}
	target := strings.TrimPrefix(u.URL, "http://app.example.test")
	if status, body := get(h, target); status != 200 || body != "value" {
		t.Fatalf("the local store: %d %q", status, body)
	}
	// the same signature does not open another store, and a store that is not served has no route
	if status, body := get(h, strings.Replace(target, "/object-stores/local?", "/object-stores/remote?", 1)); status != 403 || !strings.Contains(body, objectroutes.CodeInvalid) {
		t.Errorf("the remote store: %d %q", status, body)
	}
	if status, _ := get(h, "/object-stores/local"); status != 403 {
		t.Errorf("no query: %d", status)
	}
	if status, _ := get(h, "/object-stores/local/a"); status != 404 {
		t.Errorf("a key in the path: %d", status)
	}
}

func TestTheRoutesWithoutAStoreToServeRefuseEverything(t *testing.T) {
	t.Parallel()
	_, h := start(t)
	if status, body := get(h, "/object-stores/any?v=1&key=a&exp=9999999999&kid=process&sig=AAAA"); status != 403 || !strings.Contains(body, objectroutes.CodeInvalid) {
		t.Errorf("%d %q", status, body)
	}
}
