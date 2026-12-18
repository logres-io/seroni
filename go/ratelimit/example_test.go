package ratelimit_test

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/ratelimit"
)

// A Policy is limit requests per period with a burst. MustPolicy is for a value written in code;
// NewPolicy and PolicyOf return an error for a number that is out of range.
func ExampleNewPolicy() {
	p, err := ratelimit.NewPolicy(100, time.Minute, 20)
	fmt.Println(p.Limit(), p.Period(), p.Burst(), err)
	_, err = ratelimit.PolicyOf(0, time.Minute)
	fmt.Println(err != nil)
	fmt.Println(ratelimit.MustPolicy(10, time.Second, 10).Burst(), ratelimit.Unlimited.IsUnlimited())
	// Output:
	// 100 1m0s 20 <nil>
	// true
	// 10 true
}

// A memory limiter keeps its budgets in this process; Acquire takes one request's cost under a
// key and returns Allowed or Limited. With several replicas, use the Redis limiter instead.
func ExampleNewMemory() {
	limiter, err := ratelimit.NewMemory("import", ratelimit.MustPolicy(2, time.Hour, 2))
	if err != nil {
		panic(err)
	}
	for range 3 {
		d, _ := limiter.Acquire(context.Background(), "acme", 1)
		switch d := d.(type) {
		case ratelimit.Allowed:
			fmt.Println("allowed, remaining", d.Remaining)
		case ratelimit.Limited:
			fmt.Println("limited, retry in more than a minute:", d.RetryAfter > time.Minute)
		}
	}
	fmt.Println(limiter.Name(), limiter.Size())
	// Output:
	// allowed, remaining 1
	// allowed, remaining 0
	// limited, retry in more than a minute: true
	// import 1
}

// Middleware answers a request over the limit with 429 RATE_LIMITED and Retry-After; a key
// function decides whose budget a request uses. Put it on one route with httpfw.With, here a
// login route that denies requests when the limiter's store fails.
func ExampleMiddleware() {
	limiter, _ := ratelimit.NewMemory("login", ratelimit.MustPolicy(1, time.Hour, 1))
	limit, err := ratelimit.Middleware(limiter, ratelimit.ClientAddress(),
		ratelimit.WithOnStoreFailure(ratelimit.Deny), ratelimit.WithHeaders(false))
	if err != nil {
		panic(err)
	}
	rt := httpfw.NewRoutes("auth")
	rt.Handle("POST /login", func(w http.ResponseWriter, _ *http.Request) error {
		httpfw.NoContent(w)
		return nil
	}, httpfw.With(limit))
	d, err := httpfw.Compile([]*httpfw.Routes{rt})
	if err != nil {
		panic(err)
	}
	for range 2 {
		w := httptest.NewRecorder()
		d.ServeHTTP(w, httptest.NewRequest("POST", "/login", nil))
		fmt.Println(w.Code, w.Header().Get("Retry-After") != "")
	}
	// Output:
	// 204 false
	// 429 true
}

// The key functions: ClientAddress is the connection's peer, ForwardedFor the address a trusted
// proxy saw, Header any header, and Client and Principal the signed-in caller's tenant and user.
func ExampleForwardedFor() {
	key, err := ratelimit.ForwardedFor(1)
	if err != nil {
		panic(err)
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("X-Forwarded-For", "6.6.6.6, 203.0.113.9")
	fmt.Println(key(r))
	apiKey := ratelimit.Header("X-Api-Key")
	r.Header.Set("X-Api-Key", "k-1")
	fmt.Println(strings.HasPrefix(apiKey(r), "h:")) // the header value is hashed, never kept
	_ = []ratelimit.KeyFunc{ratelimit.Client(), ratelimit.Principal(), ratelimit.ClientAddress()}
	// Output:
	// ip:203.0.113.9
	// true
}

// WithPolicy gives each request its own policy, for example a larger budget for a paying plan;
// Unlimited lets a caller through without counting it. The limiter must be a PolicyLimiter, as
// both shipped limiters are.
func ExampleWithPolicy() {
	limiter, _ := ratelimit.NewMemory("api", ratelimit.MustPolicy(10, time.Minute, 10))
	premium := ratelimit.MustPolicy(1000, time.Minute, 100)
	_, err := ratelimit.Middleware(limiter, ratelimit.Header("X-Api-Key"),
		ratelimit.WithCost(1),
		ratelimit.WithPolicy(func(r *http.Request) (ratelimit.Policy, bool, error) {
			switch r.Header.Get("X-Plan") {
			case "internal":
				return ratelimit.Unlimited, true, nil
			case "premium":
				return premium, true, nil
			}
			return ratelimit.Policy{}, false, nil // the limiter's default policy
		}))
	fmt.Println(err)
	// Output: <nil>
}
