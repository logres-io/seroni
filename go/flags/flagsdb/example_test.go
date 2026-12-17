package flagsdb_test

import (
	"context"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/flags/flagsdb"
	"seroni.logres.io/go/fw"
)

var labelPrinter = flags.Bool("shipping.new-label-printer", false)

// Declare adds the flags migration set (the fw_feature_flags tables) to the application.
func ExampleDeclare() {
	app := fw.New("shipping")
	flagsdb.Declare(app)
	_ = flags.Declare(app, labelPrinter.Definition())
}

// Driver stores flags in PostgreSQL, with cross-replica invalidation through LISTEN/NOTIFY.
// Instance picks a database instance other than the default.
func ExampleDriver() {
	var (
		dbs *database.Databases
		d   *flags.Declared
	)
	build := func(ctx context.Context, b *fw.Boot) (*flags.Flags, error) {
		return flags.Build(ctx, b, d, flags.WithDriver(flagsdb.Driver(dbs, flagsdb.Instance("main"))))
	}
	_ = build
}

// NewStore is the store over one database handle, for code that builds Flags itself; it is both
// the SnapshotSource and the Manager.
func ExampleNewStore() {
	build := func(db *database.DB) (*flags.Flags, error) {
		store := flagsdb.NewStore(db, fw.SystemClock())
		return flags.New([]flags.Definition{labelPrinter.Definition()}, store,
			flags.WithManager(store), flags.WithDriverName("database"))
	}
	_ = build
}

// Migrations is the file set of the tables, for tooling that applies them itself.
func ExampleMigrations() {
	_ = flagsdb.Migrations()
}
