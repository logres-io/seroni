package jetgen_test

import (
	"context"
	"fmt"
	"os"

	"seroni.logres.io/go/sqlfw/jetgen"
)

// Generate writes go-jet's table, view and enum code for one schema of a migrated database to
// dir/<schema>/{table,view,enum}, replacing what was there. Applications do not call it: "fwsql
// generate" and "fwsql jet" do, against an embedded PostgreSQL they migrate first. It is for a
// tool of your own that already has a database.
func ExampleGenerate() {
	dsn := os.Getenv("FW_SQL_DATABASE_URL") // a migrated database
	err := jetgen.Generate(context.Background(), dsn, "public", "internal/jet", os.Stderr)
	fmt.Println(err)
}
