// Package database is the framework's PostgreSQL access (database-and-redis contract sections 1
// and 2): named instances on pgxpool, a start-up ping and a health check per instance, the
// migration runner on fw_schema_history (shared with the Java framework, so a Go service can take
// over a Java service's database), and the dynamic-query [Filter].
//
//	db := database.Declare(app)                // in main, before Launch: one instance, main
//	dbs, err := database.Connect(ctx, b, db)   // in build: pools, pings, health, closed at shutdown
//	err = database.Migrate(ctx, b, dbs)        // the declared migration sets, on the default instance
//
// The names of the instances are given in code (database.Instances); each one's settings are
// database.instances.<name>.url and the others of [Declare], read from the environment or .env
// (DATABASE_INSTANCES_MAIN_URL).
package database

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
)

// ModuleID is the database module's id.
const ModuleID = "database"

// instance is the declared settings of one named database instance.
type instance struct {
	name     string
	url      config.Handle[string]
	username config.Handle[string]
	password config.Handle[config.Secret]
	poolMax  config.Handle[int]
	minIdle  config.Handle[int]
	timeout  config.Handle[time.Duration]
	migrate  config.Handle[bool]
}

// declareInstance declares the settings database.instances.<name>.<key> of an instance: url,
// username, password, pool.max, pool.min-idle, pool.connect-timeout and migrate.
func declareInstance(d *fw.Declarer, name string) instance {
	p := "database.instances." + name + "."
	return instance{
		name: name,
		url: config.Declare(d, config.String(p+"url",
			"jdbc:postgresql://host:port/db or postgres://... (the jdbc: prefix is dropped)").Required()),
		username: config.Declare(d, config.String(p+"username", "User name; wins over one in the URL.")),
		password: config.Declare(d, config.SecretValue(p+"password", "Password; wins over one in the URL.")),
		poolMax: config.Declare(d, config.Int(p+"pool.max", "Most connections in the pool (1 to 1000).").
			WithDefault(10).Checked(config.Between(1, 1000))),
		minIdle: config.Declare(d, config.Int(p+"pool.min-idle", "Idle connections the pool keeps (0 to pool.max).").WithDefault(1)),
		timeout: config.Declare(d, config.Duration(p+"pool.connect-timeout", "Time to open a connection (250ms to 5m).").
			WithDefault(5*time.Second).Checked(config.Between(250*time.Millisecond, 5*time.Minute))),
		migrate: config.Declare(d, config.Bool(p+"migrate",
			"Whether the migration sets are applied to this instance when it is the default one.").WithDefault(true)),
	}
}

// Declared is the database module's declaration, from [Declare].
type Declared struct {
	instances []instance
	names     []string
	named     bool
	hostPools []hostPool
}

// hostInstanceName is the grammar of an instance name, as a configuration key segment.
var hostInstanceName = regexp.MustCompile(`^[a-z][a-z0-9-]*$`)

// hostPool is a pool the host process owns, handed over as an instance ([WithPool]).
type hostPool struct {
	name string
	pool *pgxpool.Pool
}

// DeclareOption changes the declaration of [Declare].
type DeclareOption func(*Declared)

// WithPool hands the module a pool that the host process already owns, as the instance name. It
// is for a process that embeds a framework application beside its own code and has its pool
// already (the Logres platform's push gateway): an application of its own names its instances
// ([Instances]) and does not use this.
//
// The instance is like a configured one to every module: [Databases.Get] returns it, it gets the
// critical health check database:<name>, and [Connect] pings it. Three things differ, because the
// pool is the host's:
//
//   - nothing about it is configured: no key under database.instances.<name> is read, and a
//     declared instance of the same name fails the start;
//   - it is not closed at shutdown: the host closes it, after the application has stopped;
//   - its statements are not timed or traced by the framework (the tracer is part of a pool's
//     configuration when it is opened), so the instance's metrics and spans are missing unless the
//     host's own pool configuration provides them.
//
// With WithPool and no [Instances] option, [Declare] declares no instance of its own. The default
// instance: when no instance is declared, the first pool handed over is the default. When instances
// are declared too, the default is the first of those, never a host's. A nil pool, a name that is not an instance name
// (lower-case letters, digits and hyphens, starting with a letter) and a name handed over twice
// fail [Connect].
func WithPool(name string, pool *pgxpool.Pool) DeclareOption {
	return func(d *Declared) { d.hostPools = append(d.hostPools, hostPool{name: name, pool: pool}) }
}

// Instances names the database instances in code (env-files contract section 7): each gets the
// settings database.instances.<name>.url and the others, and the first is the default instance.
// Names match [a-z][a-z0-9-]*. Without this option [Declare] declares one instance, main (and none
// when [WithPool] is given).
func Instances(names ...string) DeclareOption {
	return func(d *Declared) { d.names, d.named = slices.Clone(names), true }
}

// Declare declares the database module and its instances: main when no [Instances] option names
// others, with the settings database.instances.main.url, .username, .password, .pool.max,
// .pool.min-idle, .pool.connect-timeout and .migrate.
func Declare(app *fw.App, opts ...DeclareOption) *Declared {
	d := app.Module(ModuleID)
	out := &Declared{}
	for _, o := range opts {
		o(out)
	}
	if !out.named && len(out.hostPools) == 0 {
		out.names = []string{"main"}
	}
	for _, name := range out.names {
		out.instances = append(out.instances, declareInstance(d, name))
	}
	return out
}

// DB is one database instance: a pgxpool pool and its settings.
type DB struct {
	name    string
	pool    *pgxpool.Pool
	migrate bool
}

// Tx is a transaction the framework began (the use-case runner, a receiver's once). Inside a
// plan step, application code uses its Conn (dbq.New(tx.Conn())); it never begins, commits or
// rolls back.
type Tx = dbtx.Tx

// Conn is what runs a statement: the five methods sqlc's generated code asks of its DBTX, so
// dbq.New(conn) takes one. A [DB] is a Conn (each statement on a connection of the pool) and so is
// a transaction's [Tx.Conn] (every statement on the transaction's own connection). A Conn cannot
// begin, commit or roll back.
//
// A use case's Load and Execute and a repository's Find are handed one and read through it, never
// through a pool they kept: in a run of its own it is the database instance, and in a run that
// joined a caller's transaction (usecase.Defined.RunJoined) it is that transaction, so the reads
// see what the transaction wrote and take no second connection (write-path contract 4a).
type Conn = dbtx.Conn

// A DB is a Conn: each statement runs on a connection of the pool, outside any transaction.
var _ Conn = (*DB)(nil)

// Exec runs a statement on a connection of the pool.
func (db *DB) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	return db.pool.Exec(ctx, sql, args...)
}

// Query runs a query on a connection of the pool.
func (db *DB) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	return db.pool.Query(ctx, sql, args...)
}

// QueryRow runs a query of at most one row on a connection of the pool.
func (db *DB) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return db.pool.QueryRow(ctx, sql, args...)
}

// SendBatch sends a batch on a connection of the pool.
func (db *DB) SendBatch(ctx context.Context, b *pgx.Batch) pgx.BatchResults {
	return db.pool.SendBatch(ctx, b)
}

// CopyFrom copies rows into a table on a connection of the pool.
func (db *DB) CopyFrom(ctx context.Context, tableName pgx.Identifier, columnNames []string, rowSrc pgx.CopyFromSource) (int64, error) {
	return db.pool.CopyFrom(ctx, tableName, columnNames, rowSrc)
}

// Name returns the instance's name.
func (db *DB) Name() string { return db.name }

// Pool returns the pool, for reads and sqlc's generated code (dbq.New(db.Pool())).
func (db *DB) Pool() *pgxpool.Pool { return db.pool }

// Migrates reports the instance's migrate setting.
func (db *DB) Migrates() bool { return db.migrate }

// Ping checks that the database answers.
func (db *DB) Ping(ctx context.Context) error {
	_, err := db.pool.Exec(ctx, "SELECT 1")
	return err
}

// TableExists reports whether a table (or other relation), optionally schema-qualified, exists.
func (db *DB) TableExists(ctx context.Context, qualifiedName string) (bool, error) {
	var ok bool
	err := db.pool.QueryRow(ctx, "SELECT to_regclass($1) IS NOT NULL", qualifiedName).Scan(&ok)
	return ok, err
}

// RequireTable fails unless a table exists: for a capability that needs a table on an instance
// other than the default one, where migrations do not run (database contract section 2).
// needer describes who needs it, for the message.
func (db *DB) RequireTable(ctx context.Context, qualifiedName, needer string) error {
	ok, err := db.TableExists(ctx, qualifiedName)
	if err != nil {
		return fmt.Errorf("cannot check for table '%s' in database instance '%s': %w", qualifiedName, db.name, err)
	}
	if !ok {
		return fmt.Errorf("%s needs table '%s' in database instance '%s', but it does not exist; migrations do not run on this "+
			"instance, so create the table yourself or use the default database instance", needer, qualifiedName, db.name)
	}
	return nil
}

// Databases are the declared instances.
type Databases struct {
	names  []string
	def    string
	byName map[string]*DB
}

// Get returns the named instance, or an error naming the known instances.
func (d *Databases) Get(name string) (*DB, error) {
	if db, ok := d.byName[name]; ok {
		return db, nil
	}
	known := "(none)"
	if len(d.names) > 0 {
		known = strings.Join(d.names, ", ")
	}
	return nil, fmt.Errorf("no Database instance named '%s'; known instances: %s", name, known)
}

// Default returns the default instance, and false when no instance is declared.
func (d *Databases) Default() (*DB, bool) {
	db, ok := d.byName[d.def]
	if !ok || db == nil {
		return nil, false
	}
	return db, true
}

// RequireDefault returns the default instance, or an error when no database instance is declared.
func (d *Databases) RequireDefault() (*DB, error) {
	db, ok := d.Default()
	if !ok {
		return nil, fmt.Errorf("no default database instance is configured")
	}
	return db, nil
}

// Names returns the instances' names in declaration order.
func (d *Databases) Names() []string { return slices.Clone(d.names) }

// Connect opens a pool per declared instance and pings it; an instance that does not answer
// fails the start, naming it. Each instance gets the critical health check database:<name>, and
// its pool is closed at shutdown.
func Connect(ctx context.Context, b *fw.Boot, d *Declared) (*Databases, error) {
	out := &Databases{byName: make(map[string]*DB)}
	if len(d.instances) > 0 {
		out.def = d.instances[0].name
	}
	// pool.min-idle against pool.max, before any pool opens: one problem per wrong value
	var problems []fw.Problem
	for _, in := range d.instances {
		if maxConns, minIdle := in.poolMax.Get(b), in.minIdle.Get(b); minIdle < 0 || minIdle > maxConns {
			problems = append(problems, fw.Problem{
				Module: ModuleID, Key: "database.instances." + in.name + ".pool.min-idle",
				Message: fmt.Sprintf("must be 0 to pool.max (%d), was %d", maxConns, minIdle),
			})
		}
	}
	if len(problems) > 0 {
		return nil, &fw.StartupError{Problems: problems}
	}
	for _, in := range d.instances {
		name := in.name
		out.names = append(out.names, name)
		cfg, err := poolConfig(b, in)
		if err != nil {
			return nil, fmt.Errorf("database instance '%s': %w", name, err)
		}
		tr, err := newTracer(b, name)
		if err != nil {
			return nil, fmt.Errorf("database instance '%s': %w", name, err)
		}
		cfg.ConnConfig.Tracer = tr // every statement is timed and, with tracing.database, a span
		pool, err := pgxpool.NewWithConfig(ctx, cfg)
		if err != nil {
			return nil, fmt.Errorf("database instance '%s': %w", name, err)
		}
		db := &DB{name: name, pool: pool, migrate: in.migrate.Get(b)}
		b.OnShutdown("database:"+name, func(context.Context) error {
			pool.Close()
			return nil
		})
		if err := db.Ping(ctx); err != nil {
			return nil, fmt.Errorf("cannot connect to database instance '%s': %w", name, err)
		}
		b.Health("database:"+name, fw.Critical, db.Ping)
		out.byName[name] = db
	}
	if err := connectHostPools(ctx, b, d, out); err != nil {
		return nil, err
	}
	return out, nil
}

// connectHostPools adds the host's pools ([WithPool]) as instances: checked, pinged and health
// checked, never closed.
func connectHostPools(ctx context.Context, b *fw.Boot, d *Declared, out *Databases) error {
	var problems []fw.Problem
	problem := func(name, msg string) {
		problems = append(problems, fw.Problem{Module: ModuleID, Key: "database.instances." + name, Message: msg})
	}
	seen := map[string]bool{}
	for _, h := range d.hostPools {
		switch {
		case !hostInstanceName.MatchString(h.name):
			problem(h.name, "database.WithPool: not an instance name (lower-case letters, digits and hyphens, starting with a letter)")
		case h.pool == nil:
			problem(h.name, "database.WithPool: the pool is nil")
		case out.byName[h.name] != nil:
			problem(h.name, "is configured and is also a pool of the host (database.WithPool): remove one")
		case seen[h.name]:
			problem(h.name, "database.WithPool: handed over twice")
		}
		seen[h.name] = true
	}
	if len(problems) > 0 {
		return &fw.StartupError{Problems: problems}
	}
	for _, h := range d.hostPools {
		db := &DB{name: h.name, pool: h.pool, migrate: true}
		if err := db.Ping(ctx); err != nil {
			return fmt.Errorf("cannot connect to database instance '%s' (a pool of the host): %w", h.name, err)
		}
		b.Health("database:"+h.name, fw.Critical, db.Ping)
		out.names = append(out.names, h.name)
		out.byName[h.name] = db
	}
	// with no declared instance the first pool handed over is the default
	if out.def == "" && len(d.hostPools) > 0 && len(out.names) == len(d.hostPools) {
		out.def = d.hostPools[0].name
	}
	return nil
}

// Open opens one instance from a URL outside an application (tools, tests): a pool with the
// default settings, pinged.
func Open(ctx context.Context, name, rawURL string) (*DB, error) {
	cfg, err := parseURL(rawURL)
	if err != nil {
		return nil, err
	}
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	db := &DB{name: name, pool: pool, migrate: true}
	if err := db.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("cannot connect to database instance '%s': %w", name, err)
	}
	return db, nil
}

// Close closes the pool (an application's pools are closed at shutdown; this is for [Open]).
func (db *DB) Close() { db.pool.Close() }

func poolConfig(b *fw.Boot, in instance) (*pgxpool.Config, error) {
	cfg, err := parseURL(in.url.Get(b))
	if err != nil {
		return nil, err
	}
	if user, ok := in.username.Lookup(b); ok && user != "" {
		cfg.ConnConfig.User = user
	}
	if pw, ok := in.password.Lookup(b); ok && pw.Reveal() != "" {
		cfg.ConnConfig.Password = pw.Reveal()
	}
	cfg.MaxConns = int32(in.poolMax.Get(b))     //nolint:gosec // range-checked 1 to 1000
	cfg.MinIdleConns = int32(in.minIdle.Get(b)) //nolint:gosec // checked against pool.max in Connect
	cfg.ConnConfig.ConnectTimeout = in.timeout.Get(b)
	return cfg, nil
}

// parseURL accepts jdbc:postgresql://... (the prefix is dropped, as the Rust driver does),
// postgres://... and postgresql://...; not pgx's key=value form, which the Java framework cannot
// read either.
func parseURL(raw string) (*pgxpool.Config, error) {
	s := strings.TrimPrefix(raw, "jdbc:")
	u, err := url.Parse(s)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.Host == "" {
		return nil, errors.New("url must be jdbc:postgresql://host[:port]/db, postgres://host/db or postgresql://host/db")
	}
	cfg, err := pgxpool.ParseConfig(s)
	if err != nil {
		return nil, fmt.Errorf("url does not parse: %w", err)
	}
	return cfg, nil
}
