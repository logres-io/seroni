package database_test

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgxpool"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
)

// database.WithPool: a host process hands the module a pool it already owns (database and Redis
// contract section 1, "a pool of the host").

func hostsPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool, err := pgxpool.New(t.Context(), fwtest.NewDatabase(t).URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestAHostsPoolIsAnInstanceWithNoConfigurationAndIsNotClosedAtShutdown(t *testing.T) {
	t.Parallel()
	pool := hostsPool(t)
	// no configuration file names an instance, and no DATABASE_INSTANCES_* variable is set
	app := fw.New("embedded", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}),
		fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	declared := database.Declare(app, database.WithPool("main", pool))
	app.Module("orders").Migrations(fstest.MapFS{"V0001__create_orders.sql": {Data: []byte("CREATE TABLE orders (id text)")}})
	var dbs *database.Databases
	r, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		if dbs, err = database.Connect(ctx, b, declared); err != nil {
			return nil, err
		}
		return nil, database.Migrate(ctx, b, dbs)
	})
	if err != nil {
		t.Fatal(err)
	}
	if dbs == nil {
		t.Fatal("build did not run")
	}
	main, ok := dbs.Default()
	if !ok || main.Name() != "main" || main.Pool() != pool {
		t.Fatalf("the default instance is not the host's pool: %v %v", ok, main)
	}
	if named, err := dbs.Get("main"); err != nil || named != main {
		t.Fatalf("Get(main): %v %v", named, err)
	}
	if got := dbs.Names(); len(got) != 1 || got[0] != "main" {
		t.Fatalf("names %v", got)
	}
	if ok, err := main.TableExists(t.Context(), "orders"); err != nil || !ok {
		t.Errorf("the migration set was not applied to the host's pool: %v %v", ok, err)
	}
	if res, ok := r.Health(t.Context()).Result("database:main"); !ok || res.Status != fw.Up || res.Criticality != fw.Critical {
		t.Errorf("health database:main %+v", res)
	}
	_ = r.Shutdown()
	// the pool is the host's: the application's shutdown leaves it open
	if err := pool.Ping(context.Background()); err != nil {
		t.Errorf("the host's pool was closed at shutdown: %v", err)
	}
}

func TestAHostsPoolBesideAConfiguredInstanceIsNotTheDefault(t *testing.T) {
	t.Parallel()
	pool := hostsPool(t)
	env := map[string]string{"APP_ENV": "test", "DATABASE_INSTANCES_MAIN_URL": fwtest.NewDatabase(t).URL}
	app := fw.New("embedded", fw.WithEnvironment(env), fw.WithConfigDir(configDir(t)), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	declared := database.Declare(app, database.Instances("main"), database.WithPool("platform", pool))
	var dbs *database.Databases
	r, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		dbs, err = database.Connect(ctx, b, declared)
		return nil, err
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = r.Shutdown() }()
	if dbs == nil {
		t.Fatal("build did not run")
	}
	if def, ok := dbs.Default(); !ok || def.Name() != "main" {
		t.Fatalf("default %v %v, want the configured instance main", def, ok)
	}
	platform, err := dbs.Get("platform")
	if err != nil || platform.Pool() != pool {
		t.Fatalf("Get(platform): %v %v", platform, err)
	}
	if got := strings.Join(dbs.Names(), ","); got != "main,platform" {
		t.Fatalf("names %q", got)
	}
}

func TestAHostsPoolThatCannotBeAnInstanceFailsTheStartNamingEveryProblem(t *testing.T) {
	t.Parallel()
	pool := hostsPool(t)
	env := map[string]string{"APP_ENV": "test", "DATABASE_INSTANCES_MAIN_URL": fwtest.NewDatabase(t).URL}
	app := fw.New("embedded", fw.WithEnvironment(env), fw.WithConfigDir(configDir(t)), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	declared := database.Declare(app, database.Instances("main"),
		database.WithPool("main", pool),     // configured too
		database.WithPool("Reports", pool),  // not an instance name
		database.WithPool("archive", nil),   // no pool
		database.WithPool("platform", pool), // fine
		database.WithPool("platform", pool)) // twice
	_, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		_, err := database.Connect(ctx, b, declared)
		return nil, err
	})
	var startup *fw.StartupError
	if !errors.As(err, &startup) {
		t.Fatalf("err %v, want a start-up error", err)
	}
	want := map[string]string{
		"database.instances.main":     "is configured and is also a pool of the host",
		"database.instances.Reports":  "not an instance name",
		"database.instances.archive":  "the pool is nil",
		"database.instances.platform": "handed over twice",
	}
	if len(startup.Problems) != len(want) {
		t.Fatalf("problems %+v, want one each for %v", startup.Problems, want)
	}
	for _, p := range startup.Problems {
		if msg, ok := want[p.Key]; !ok || !strings.Contains(p.Message, msg) {
			t.Errorf("problem %s: %q", p.Key, p.Message)
		}
	}
}
