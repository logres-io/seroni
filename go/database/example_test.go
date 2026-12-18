package database_test

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"testing/fstest"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

// sqlFiles stands for the embedded directory a module keeps its migrations in
// (//go:embed sql, then fs.Sub(files, "sql") to make it a root).
var sqlFiles = fstest.MapFS{
	"V1__create_orders.sql": {Data: []byte("CREATE TABLE orders (id text PRIMARY KEY, client_id text NOT NULL, customer text NOT NULL)")},
}

// Declare declares the database module (before Launch); Connect, in the build function, opens a
// pool for every configured instance, pings it, adds the critical health check database:<name> and
// closes the pool at shutdown. Migrate then applies the migration sets that modules contributed
// with fw.Declarer.Migrations to the default instance. This is the usual start of a build function.
func ExampleConnect() {
	app := fw.New("orders")
	db := database.Declare(app)

	app.Module("orders").Migrations(sqlFiles) // V1__create_orders.sql, V2__...

	os.Exit(app.Launch(context.Background(), os.Args[1:], func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		dbs, err := database.Connect(ctx, b, db)
		if err != nil {
			return nil, err
		}
		if err := database.Migrate(ctx, b, dbs); err != nil {
			return nil, err
		}
		orders, err := dbs.RequireDefault() // a module takes the instance it needs
		if err != nil {
			return nil, err
		}
		b.Logger("orders").Info("database ready", slog.String("instance", orders.Name()))
		return nil, nil
	}))
}

// Databases are the configured instances: Default and RequireDefault return the default one, Get
// a named one (an error names the known instances), Names lists them in configuration order.
func ExampleDatabases_Get() {
	report := func(dbs *database.Databases) { // dbs is from database.Connect
		reporting, err := dbs.Get("reporting")
		if err != nil {
			fmt.Println(err) // no Database instance named 'reporting'; known instances: main
			return
		}
		fmt.Println(dbs.Names(), reporting.Name())
	}
	_ = report
}

// A DB gives the pool for reads and for sqlc's generated code (dbq.New(db.Pool())). Writes go
// through a use case's transaction, never a pool you begin yourself.
func ExampleDB_Pool() {
	customerOf := func(ctx context.Context, db *database.DB) { // db is from Databases.RequireDefault
		var customer string
		err := db.Pool().QueryRow(ctx, "SELECT customer FROM orders WHERE id = $1", "ord_1").Scan(&customer)
		fmt.Println(customer, err)
	}
	_ = customerOf
}

// RequireTable fails start-up with a helpful message when a table a capability needs is missing
// on an instance where migrations do not run; TableExists and Ping are the checks behind it.
func ExampleDB_RequireTable() {
	check := func(ctx context.Context, db *database.DB) { // db is a non-default instance
		if err := db.RequireTable(ctx, "public.fw_outbox", "the outbox poller"); err != nil {
			fmt.Println(err)
		}
		ok, _ := db.TableExists(ctx, "reporting.daily_totals")
		fmt.Println(ok, db.Migrates(), db.Ping(ctx))
	}
	_ = check
}

// Open opens one instance from a URL outside an application: a tool or a test. Close closes the
// pool; ApplyMigrations applies migration sets to it, the runner Migrate uses.
func ExampleOpen() {
	ctx := context.Background()
	db, err := database.Open(ctx, "main", "postgres://orders:secret@localhost:5432/orders")
	if err != nil {
		fmt.Println(err)
		return
	}
	defer db.Close()

	sets := []fw.MigrationSet{{Module: "orders", Files: sqlFiles}}
	if err := database.ApplyMigrations(ctx, db, sets, slog.Default()); err != nil {
		fmt.Println(err)
	}
}

// Filter builds the WHERE clause of a dynamic list query with every value bound as a parameter;
// column names must be constants in source. Conditions given a nil or empty value are left out,
// so a search form's optional fields need no ifs.
func ExampleFilter() {
	var f database.Filter
	f.Eq("client_id", "acme")
	status := "PAID"
	f.EqPtr("status", &status)
	f.EqPtr("carrier", nil) // no condition
	f.Any("region", []string{"emea", "apac"})
	f.Clause("total >= $%d", 100)
	f.Cond("deleted_at IS NULL")
	limit := f.Arg(25) // an argument outside the WHERE clause

	sql := "SELECT id FROM orders" + f.Where() + fmt.Sprintf(" ORDER BY id LIMIT $%d", limit)
	fmt.Println(sql)
	fmt.Println(f.Args()...)
	// Output:
	// SELECT id FROM orders WHERE client_id = $1 AND status = $2 AND region = ANY($3) AND total >= $4 AND deleted_at IS NULL ORDER BY id LIMIT $5
	// acme PAID [emea apac] 100 25
}

// An empty Filter renders no WHERE at all.
func ExampleFilter_Where() {
	var f database.Filter
	fmt.Printf("%q\n", "SELECT id FROM orders"+f.Where())
	// Output: "SELECT id FROM orders"
}
