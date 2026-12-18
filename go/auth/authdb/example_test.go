package authdb_test

import (
	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/auth/authdb"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

// The database session store keeps browser sessions in PostgreSQL so every replica sees them.
// Declare adds the migration at declaration time; Factory names the store at Build and starts the
// loop that purges expired sessions.
func ExampleFactory() {
	setup := func(app *fw.App, dbs *database.Databases) {
		authdb.Declare(app)
		_ = auth.SessionStore(authdb.Factory(dbs))
	}
	_ = setup
}

// NewStore is the store itself, for a test of code that takes an auth.Store.
func ExampleNewStore() {
	var (
		db    *database.DB
		clock fw.Clock
	)
	var store auth.Store = authdb.NewStore(db, clock)
	_ = store
}
