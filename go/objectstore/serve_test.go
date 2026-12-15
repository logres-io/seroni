package objectstore_test

import (
	"bytes"
	"context"
	"maps"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/objectstore"
	"seroni.logres.io/go/objectstore/objectroutes"
)

// served is one store named "t" in a started application whose signed routes answer on a real
// HTTP server.
type served struct {
	store  objectstore.Store
	stores *objectstore.Stores
	url    string // the server's base URL, which is object-stores.signed-urls.public-base-url
	client *http.Client
	logs   *syncBuffer
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// serve starts an application with APP_ENV=test, the store f makes under the name "t", and the
// signed routes on an HTTP server of their own. env adds to the environment (settings as
// OBJECT_STORES_...); opts add to the application's options (a clock).
func serve(t *testing.T, env map[string]string, f objectstore.StoreFactory, opts ...fw.Option) *served {
	t.Helper()
	// The server exists before the application so that its URL can be the public base URL.
	var handler atomic.Pointer[http.Handler]
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h := handler.Load(); h != nil {
			(*h).ServeHTTP(w, r)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(srv.Close)
	environ := map[string]string{"APP_ENV": "test", "OBJECT_STORES_SIGNED_URLS_PUBLIC_BASE_URL": srv.URL}
	maps.Copy(environ, env)
	out := &served{url: srv.URL, client: srv.Client(), logs: &syncBuffer{}}
	all := []fw.Option{fw.WithEnvironment(environ), fw.WithConfigDir(t.TempDir()), fw.WithOutput(out.logs, out.logs)}
	app := fw.New("objectstore-test", append(all, opts...)...)
	d := objectstore.Declare(app)
	r, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		stores, err := objectstore.Build(ctx, b, d, objectstore.WithStore("t", f))
		if err != nil {
			return nil, err
		}
		dispatcher, err := httpfw.Compile([]*httpfw.Routes{objectroutes.New(stores)}, httpfw.WithLogger(b.Logger("http")), httpfw.WithClock(b.Clock()))
		if err != nil {
			return nil, err
		}
		var h http.Handler = dispatcher
		handler.Store(&h)
		out.stores = stores
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Shutdown() })
	s, err := out.stores.Get("t")
	if err != nil {
		t.Fatal(err)
	}
	out.store = s
	return out
}
