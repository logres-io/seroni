// Command fwsql is the service's checked-SQL tool: the framework's tooling with the service's
// migration sets, the framework's outbox set first, then the sample items' (the order they are
// applied in). The service's set is read from its directory by path, so the command compiles before
// the code generated from it exists.
//
//	go run ./tools/fwsql generate   # .fw/schema and sampleitem/internal/dbq
//	go run ./tools/fwsql check      # fails when either is stale or a query does not prepare
package main

import (
	"context"
	"os"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/sqlfw"
	"seroni.logres.io/go/usecase"
)

func main() {
	os.Exit(sqlfw.Main(context.Background(), os.Args[1:], sqlfw.Config{
		Sets: []fw.MigrationSet{
			{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()},
			sqlfw.MigrationDir("sample-items", "sampleitem/migrations"),
		},
	}))
}
