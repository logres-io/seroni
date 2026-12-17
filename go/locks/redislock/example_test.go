package redislock_test

import (
	"context"

	"github.com/redis/go-redis/v9"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/locks/redislock"
	"seroni.logres.io/go/redisfw"
)

// Store backs a named lock instance with Redis. Prefix keeps this service's keys apart
// from other users of the server (default redislock.DefaultPrefix); Connection picks a
// Redis connection other than the default.
func ExampleStore() {
	var (
		clients *redisfw.Clients
		lk      *locks.Declared
	)
	build := func(ctx context.Context, b *fw.Boot) (*locks.Locks, error) {
		return locks.Build(ctx, b, lk,
			locks.WithStore("shared", redislock.Store(clients,
				redislock.Prefix("shipping:lock:"),
				redislock.Connection("cache"))))
	}
	_ = build
}

// NewStore is the driver over one go-redis client; it loads the Lua scripts, so it can fail.
func ExampleNewStore() {
	lockOn := func(ctx context.Context, client *redis.Client) (*locks.Lock, error) {
		store, err := redislock.NewStore(ctx, client, redislock.DefaultPrefix)
		if err != nil {
			return nil, err
		}
		return locks.New(store), nil
	}
	_ = lockOn
}

// Scripts returns the three Lua scripts shared with the Java framework.
func ExampleScripts() {
	acquire, refresh, release := redislock.Scripts()
	_, _, _ = acquire, refresh, release
}
