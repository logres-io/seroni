package fwtest_test

import (
	"context"
	"encoding/json/v2"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/httpfw"
)

// tb stands in for the *testing.T an application's test receives, so the examples can run. Its
// methods are the ones the examples reach; a failed assertion would stop the example with a panic.
type tb struct{ testing.TB }

func (tb) Helper()                   {}
func (tb) Context() context.Context  { return context.Background() }
func (tb) Fatalf(f string, a ...any) { panic(fmt.Sprintf(f, a...)) }
func (tb) Fatal(a ...any)            { panic(fmt.Sprint(a...)) }
func (tb) Cleanup(func())            {}
func (tb) Errorf(f string, a ...any) { panic(fmt.Sprintf(f, a...)) }

type order struct {
	ID    string `json:"id"`
	Total int    `json:"total"`
}

// ordersAPI is the handler under test: any http.Handler, here a mux with two routes.
func ordersAPI() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /orders/{id}", func(w http.ResponseWriter, r *http.Request) {
		cx, err := fwtest.ContextResolver().Resolve(r)
		if err != nil {
			http.Error(w, `{"error":"UNAUTHENTICATED"}`, http.StatusUnauthorized)
			return
		}
		_ = json.MarshalWrite(w, order{ID: r.PathValue("id"), Total: len(cx.Client().String())})
	})
	mux.HandleFunc("POST /orders", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "last-order", Value: "ord_1"})
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"id":"ord_1","total":4200}`))
	})
	return mux
}

// NewClient calls a handler in memory, with no port bound. As attaches the fw.Context the
// handler's ContextResolver will see; assertions return the response so they chain.
func ExampleNewClient() {
	t := tb{}
	api := fwtest.NewClient(t, ordersAPI())

	api.Get("/orders/ord_7").AssertError(http.StatusUnauthorized, "UNAUTHENTICATED")

	acme := api.As(fw.ContextFor(fw.MustClientID("acme")))
	got := fwtest.DecodeJSON[order](acme.Get("/orders/ord_7").AssertOK())
	fmt.Println(got.ID, got.Total)
	// Output: ord_7 4
}

// ContextResolver is the httpfw.ContextResolver to give a test server: it answers with whatever
// Context Client.As attached, and 401 UNAUTHENTICATED when none was.
func ExampleContextResolver() {
	resolver := fwtest.ContextResolver() // an httpfw.ContextResolver
	_ = resolver                         // pass it where the application's real resolver goes
}

// Post sends a JSON body; Put, Patch, Delete and PostForm are the same. The client keeps the
// cookies the server sets, and Header adds a header to one request only.
func ExampleClient_Post() {
	t := tb{}
	api := fwtest.NewClient(t, ordersAPI())

	res := api.Post("/orders", map[string]any{"sku": "A-1", "qty": 2}, fwtest.Header("Idempotency-Key", "k-1")).
		AssertCreated()
	fmt.Println(res.Status(), res.Text())

	ck, ok := api.Cookie("last-order")
	if ck == nil {
		fmt.Println("no cookie")
		return
	}
	fmt.Println(ck.Value, ok, len(api.Cookies()))
	api.ClearCookies()
	fmt.Println(len(api.Cookies()))
	// Output:
	// 201 {"id":"ord_1","total":4200}
	// ord_1 true 1
	// 0
}

// WithBearer, WithHeader, WithOrigin and SameOrigin return derived clients, each with its own
// cookie jar, so one test can act as several callers.
func ExampleClient_WithBearer() {
	api := fwtest.NewClient(tb{}, ordersAPI())

	service := api.WithBearer("token-123")
	browser := api.SameOrigin().WithOrigin("https://orders.acme.example")
	custom := api.WithHeader("X-Request-Source", "batch")
	_, _, _ = service, browser, custom
}

// Decode reads the JSON body into a value you own; DecodeJSON returns it by type.
func ExampleResponse_Decode() {
	api := fwtest.NewClient(tb{}, ordersAPI())
	var got order
	api.Post("/orders", nil).AssertStatus(http.StatusCreated).Decode(&got)
	fmt.Println(got.Total, api.Post("/orders", nil).Header().Get("Set-Cookie") != "")
	// Output: 4200 true
}

// AssertValidationError checks a 400 VALIDATION envelope and the fields it names; AssertNoContent
// checks a 204. A handler that answers neither fails the test.
func ExampleResponse_AssertValidationError() {
	check := func(api *fwtest.Client) { // api is from fwtest.NewClient(t, handler)
		api.Post("/orders", map[string]any{"qty": -1}).AssertValidationError("sku", "qty")
		api.Delete("/orders/ord_7").AssertNoContent()
	}
	_ = check
}

// Clock is a fake fw.Clock that a test sets and moves; give it to the application with
// fw.WithClock.
func ExampleClock() {
	clock := fwtest.NewClock(time.Date(2026, 12, 17, 9, 0, 0, 0, time.UTC))
	var _ fw.Clock = clock

	clock.Advance(36 * time.Hour)
	fmt.Println(clock.Now().Format(time.DateTime))
	clock.Set(time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC))
	fmt.Println(clock.Now().Format(time.DateOnly))
	// Output:
	// 2026-12-18 21:00:00
	// 2027-01-01
}

// A test binary that uses PostgreSQL or Redis has a TestMain that calls Main. Template prepares
// the template database once (here by applying migrations); each test's database is a clone.
func ExampleMain() {
	var m *testing.M // the TestMain's parameter
	fwtest.Main(m, fwtest.Template(func(ctx context.Context, url string) error {
		conn, err := pgx.Connect(ctx, url)
		if err != nil {
			return err
		}
		defer conn.Close(ctx)
		_, err = conn.Exec(ctx, `CREATE TABLE orders (id text PRIMARY KEY, client text NOT NULL)`)
		return err
	}))
}

// NewDatabase returns a fresh database cloned from the template and drops it when the test
// ends, so tests may run in parallel. It needs Main in the package's TestMain.
func ExampleNewDatabase() {
	use := func(t testing.TB) { // the test's t
		db := fwtest.NewDatabase(t)
		fmt.Println(db.Name, db.URL)
	}
	_ = use
}

// NewRedis returns the test binary's Redis and a key prefix of this test's own; keys under the
// prefix belong to the test.
func ExampleNewRedis() {
	use := func(t testing.TB) { // the test's t
		rds := fwtest.NewRedis(t)
		fmt.Println(rds.URL, rds.Prefix+"orders:ord_7")
	}
	_ = use
}

// FreePort returns a free TCP port on 127.0.0.1, never 15432 or 8080.
func ExampleFreePort() {
	port, err := fwtest.FreePort()
	fmt.Println(port > 0, err)
	// Output: true <nil>
}

// OpenAPI builds the application's OpenAPI document as the openapi command does and fails the
// test on any problem, listing them all.
func ExampleOpenAPI() {
	check := func(t testing.TB) { // the test's t
		app := fw.New("orders")
		web := httpfw.Declare(app)
		web.Info("orders", "1")
		doc := fwtest.OpenAPI(t, web)
		fmt.Println(len(doc) > 0)
	}
	_ = check
}
