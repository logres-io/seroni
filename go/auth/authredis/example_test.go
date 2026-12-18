package authredis_test

import (
	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/auth/authredis"
	"seroni.logres.io/go/redisfw"
)

// The Redis session store keeps sessions in the default Redis instance, with Redis expiring them.
func ExampleFactory() {
	var clients *redisfw.Clients
	_ = auth.SessionStore(authredis.Factory(clients))
}

// ReplayCacheOf is the shared cache of field-worker proofs already seen, so a replayed DPoP proof
// is refused by every replica.
func ExampleReplayCacheOf() {
	setup := func(clients *redisfw.Clients) {
		cache, err := authredis.ReplayCacheOf(clients)
		if err != nil {
			return
		}
		_ = auth.FieldWorkers(auth.FieldReplay(cache))
	}
	_ = setup
}
