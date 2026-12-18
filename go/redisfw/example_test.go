package redisfw_test

import (
	"context"
	"fmt"
	"os"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/redisfw"
)

// Declare declares the Redis module (before Launch); Connect, in the build function, opens a
// client for every configured instance, pings it, adds the critical health check redis:<name> and
// closes it at shutdown. A module takes the instance it needs; Redis() is the go-redis client.
func ExampleConnect() {
	app := fw.New("orders")
	rd := redisfw.Declare(app)

	os.Exit(app.Launch(context.Background(), os.Args[1:], func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		clients, err := redisfw.Connect(ctx, b, rd)
		if err != nil {
			return nil, err
		}
		cache, err := clients.RequireDefault()
		if err != nil {
			return nil, err
		}
		err = cache.Redis().Set(ctx, "orders:last-sync", "ok", time.Hour).Err()
		return nil, err
	}))
}

// Clients are the configured instances: Default and RequireDefault return the default one, Get a
// named one (an error names the known instances), Names lists them in configuration order.
func ExampleClients_Get() {
	report := func(clients *redisfw.Clients) { // clients is from redisfw.Connect
		sessions, err := clients.Get("sessions")
		if err != nil {
			fmt.Println(err) // no Redis instance named 'sessions'; known instances: cache
			return
		}
		fmt.Println(clients.Names(), sessions.Name())
		if def, ok := clients.Default(); ok {
			fmt.Println(def.Name(), def.Ping(context.Background()))
		}
	}
	_ = report
}

// Open opens one client from a redis:// or rediss:// URL outside an application: a tool or a test.
// Close closes it.
func ExampleOpen() {
	ctx := context.Background()
	c, err := redisfw.Open(ctx, "cache", "redis://localhost:6379/2")
	if err != nil {
		fmt.Println(err)
		return
	}
	defer func() { _ = c.Close() }()
	fmt.Println(c.Name(), c.Ping(ctx))
}
