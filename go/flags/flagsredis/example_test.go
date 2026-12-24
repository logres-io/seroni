package flagsredis_test

import (
	"context"

	"github.com/redis/go-redis/v9"

	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/flags/flagsredis"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/redisfw"
)

var labelPrinter = flags.Bool("shipping.new-label-printer", false)

// Driver stores flags in Redis with pub/sub invalidation. Prefix isolates this service's keys
// (default flagsredis.PrefixFor the application); Connection names a Redis connection other than the default.
func ExampleDriver() {
	var (
		clients *redisfw.Clients
		d       *flags.Declared
	)
	build := func(ctx context.Context, b *fw.Boot) (*flags.Flags, error) {
		return flags.Build(ctx, b, d, flags.WithDriver(flagsredis.Driver(clients,
			flagsredis.Prefix("shipping:flags:"), flagsredis.Connection("cache"))))
	}
	_ = build
}

// NewStore is the store over one go-redis client; it is both the SnapshotSource and the Manager.
func ExampleNewStore() {
	build := func(client *redis.Client) (*flags.Flags, error) {
		store := flagsredis.NewStore(client, flagsredis.PrefixFor("shipping"), fw.SystemClock())
		return flags.New([]flags.Definition{labelPrinter.Definition()}, store, flags.WithManager(store))
	}
	_ = build
}
