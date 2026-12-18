package redisrl_test

import (
	"context"
	"time"

	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/ratelimit"
	"seroni.logres.io/go/ratelimit/redisrl"
	"seroni.logres.io/go/redisfw"
)

// The Redis limiter shares one budget between replicas. Build it in the application's build
// function, after the Redis connections were made; New loads its script, so it needs the server.
func ExampleFromClient() {
	build := func(ctx context.Context, redis *redisfw.Client) {
		limiter, err := redisrl.FromClient(ctx, "login", redis,
			ratelimit.MustPolicy(5, time.Minute, 5), redisrl.Prefix("acme:rl:"))
		if err != nil {
			return
		}
		limit, _ := ratelimit.Middleware(limiter, ratelimit.ClientAddress(), ratelimit.WithOnStoreFailure(ratelimit.Deny))
		routes := httpfw.NewRoutes("auth")
		_ = routes
		_ = limit
	}
	_ = build
}
