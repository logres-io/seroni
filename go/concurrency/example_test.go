package concurrency_test

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"time"

	"seroni.logres.io/go/concurrency"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/ratelimit"
)

// New builds a limiter: a number of permits (MaxConcurrent), a bounded first-in-first-out queue and
// how long a queued request may wait. Zero values mean the defaults; NoQueue means no queue.
func ExampleNew() {
	api, err := concurrency.New("api", concurrency.Policy{MaxConcurrent: 200, MaxQueued: 200, MaxWait: time.Second})
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(api.Name(), api.Policy().MaxConcurrent, api.Policy().MaxQueued, api.Policy().MaxWait, err)

	exports, err := concurrency.New("exports", concurrency.Policy{MaxConcurrent: 4, MaxQueued: concurrency.NoQueue})
	if err != nil {
		fmt.Println(err)
		return
	}
	fmt.Println(exports.Policy().MaxQueued, exports.Policy().MaxWait)

	_, err = concurrency.New("api", concurrency.Policy{})
	fmt.Println(err)
	// Output:
	// api 200 200 1s <nil>
	// 0 0s
	// invalid concurrency policy: MaxConcurrent must be 1 to 100000
}

// Middleware turns a limiter into route middleware; give it to Routes.Use or httpfw.With. One
// limiter may guard many routes, which then share its permits. Here a limiter with one permit and
// no queue refuses the second request, made while the first is still running, with 503 OVERLOADED.
func ExampleMiddleware() {
	limiter, err := concurrency.New("reports", concurrency.Policy{MaxConcurrent: 1, MaxQueued: concurrency.NoQueue})
	if err != nil {
		fmt.Println(err)
		return
	}
	limit, err := concurrency.Middleware(limiter)
	if err != nil {
		fmt.Println(err)
		return
	}

	inside := make(chan struct{})
	release := make(chan struct{})
	slow := limit(func(w http.ResponseWriter, _ *http.Request) error {
		close(inside)
		<-release // a long report
		return nil
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = slow(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/reports/1", nil))
	}()
	<-inside

	// The middleware returns the refusal; the framework's error mapping writes it as the response.
	err = limit(func(http.ResponseWriter, *http.Request) error { return nil })(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/reports/2", nil))
	if refused, ok := errors.AsType[*httpfw.Error](err); ok {
		fmt.Println(true, refused.Status(), refused.Code())
	}
	close(release)
	<-done
	// Output: true 503 OVERLOADED
}

// PerKey caps what one key (a client, a principal, an address) may hold, running and queued
// together, so one tenant cannot fill the permits; beyond it the answer is 429
// CONCURRENCY_LIMITED. WithMetrics, WithLogger and WithClock are the other options.
func ExampleMiddleware_perKey() {
	limiter, err := concurrency.New("api", concurrency.Policy{MaxConcurrent: 100, MaxQueued: 100, MaxWait: 500 * time.Millisecond})
	if err != nil {
		fmt.Println(err)
		return
	}
	reg, err := metrics.NewRegistry()
	if err != nil {
		fmt.Println(err)
		return
	}

	limit, err := concurrency.Middleware(limiter,
		concurrency.PerKey(ratelimit.Client(), 20), // one client holds at most 20 of the 200
		concurrency.WithMetrics(reg),
	)
	_ = limit // an httpfw.Middleware: give it to Routes.Use or httpfw.With
	fmt.Println(err)
	// Output: <nil>
}
