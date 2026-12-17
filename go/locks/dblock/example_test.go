package dblock_test

import (
	"context"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/locks/dblock"
)

// Declare adds the fw_lock migration to the application, next to locks.Declare.
func ExampleDeclare() {
	app := fw.New("shipping")
	_ = locks.Declare(app)
	dblock.Declare(app)
}

// Store backs a named lock instance with PostgreSQL, so every replica of the service excludes
// the others. Instance puts it on a database instance other than the default.
func ExampleStore() {
	var (
		dbs *database.Databases
		lk  *locks.Declared
	)
	build := func(ctx context.Context, b *fw.Boot) (*locks.Locks, error) {
		return locks.Build(ctx, b, lk,
			locks.WithStore("main", dblock.Store(dbs)),
			locks.WithStore("ledger", dblock.Store(dbs, dblock.Instance("ledger"))),
			locks.DefaultStore("main"))
	}
	_ = build
}

// NewStore is the driver over one database handle, for code that builds the lock itself.
func ExampleNewStore() {
	lockOn := func(ctx context.Context, db *database.DB) (locks.Acquisition, error) {
		lock := locks.New(dblock.NewStore(db))
		return lock.TryAcquire(ctx, locks.MustServiceKey("order-import"), 30*time.Second)
	}
	_ = lockOn
}

// Statements returns the three SQL statements shared with the Java framework; Migrations is
// the file set that creates fw_lock.
func ExampleStatements() {
	acquire, refresh, release := dblock.Statements()
	_, _, _ = acquire, refresh, release
	_ = dblock.Migrations()
}
