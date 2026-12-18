package sqlfw_test

import (
	"context"
	"fmt"
	"os"

	"github.com/go-jet/jet/v2/postgres"
	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/sqlfw"
)

// orders stands for the table code that "fwsql generate" writes (internal/jet/public/table).
var (
	ordersID       = postgres.StringColumn("id")
	ordersClientID = postgres.StringColumn("client_id")
	ordersCustomer = postgres.StringColumn("customer")
	ordersTotal    = postgres.IntegerColumn("total")
	orders         = postgres.NewTable("public", "orders", "", ordersID, ordersClientID, ordersCustomer, ordersTotal)
)

type orderRow struct {
	ID       string
	Customer string
	Total    int64
}

// Query runs a statement built with go-jet on pgx and scans every row with a pgx scanner:
// jet builds the SQL, pgx runs it, and jet's own result mapper is never used. Any value with an
// Sql method is a Statement.
func ExampleQuery() {
	list := func(ctx context.Context, db *database.DB) { // db is from Databases.RequireDefault
		stmt := postgres.SELECT(ordersID, ordersCustomer, ordersTotal).
			FROM(orders).
			WHERE(ordersClientID.EQ(postgres.String("acme")).AND(ordersTotal.GT_EQ(postgres.Int(100)))).
			ORDER_BY(ordersTotal.DESC()).
			LIMIT(10)

		rows, err := sqlfw.Query(ctx, db, stmt, pgx.RowToStructByPos[orderRow])
		fmt.Println(len(rows), err)
	}
	_ = list
}

// A jet statement is a Statement: Sql returns the text with $n placeholders and the arguments to
// bind to them, so a value is never put in the text.
func ExampleStatement() {
	var stmt sqlfw.Statement = postgres.SELECT(ordersID).FROM(orders).WHERE(ordersCustomer.EQ(postgres.String("cus_7")))

	query, args := stmt.Sql()
	fmt.Print(query)
	fmt.Println(args)
	// Output:
	// SELECT orders.id AS "orders.id"
	// FROM public.orders
	// WHERE orders.customer = $1::text;
	// [cus_7]
}

// An application wires "fwsql" in a small program of its own, because only it knows its migration
// sets: the framework's sets first, then its own. MigrationDir names a set by its directory so the
// command compiles without the application's packages (which need the generated queries).
// Commands: schema, generate, check, jet; the exit code is the process's.
func ExampleMain() {
	cfg := sqlfw.Config{
		Sets: []fw.MigrationSet{
			sqlfw.MigrationDir("orders", "orders/migrations"),
		},
		Jet: &sqlfw.JetConfig{Dir: "internal/jet"},
	}
	os.Exit(sqlfw.Main(context.Background(), os.Args[1:], cfg)) // go run ./cmd/fwsql check
}

// MigrationDir is a migration set read from a directory; Main resolves it against Config.Dir.
func ExampleMigrationDir() {
	set := sqlfw.MigrationDir("orders", "orders/migrations")
	fmt.Println(set.Module)
	// Output: orders
}

// Config can switch off sqlc for an application that only uses jet, move the schema directory
// and point the tooling at an existing empty database with FW_SQL_DATABASE_URL.
func ExampleConfig() {
	cfg := sqlfw.Config{
		Dir:          "services/orders",
		SchemaDir:    ".fw/schema",
		SqlcDisabled: true,
		Jet:          &sqlfw.JetConfig{Dir: "internal/jet", Schema: "public"},
	}
	fmt.Println(cfg.Dir, sqlfw.EnvDatabaseURL, sqlfw.SqlcVersion)
	// Output: services/orders FW_SQL_DATABASE_URL v1.31.1
}
