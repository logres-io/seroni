package dblock_test

import (
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/locks/dblock"
	"seroni.logres.io/go/locks/lockstest"
)

func TestMain(m *testing.M) {
	fwtest.Main(m, fwtest.Template(func(ctx context.Context, url string) error {
		db, err := database.Open(ctx, "main", url)
		if err != nil {
			return err
		}
		defer db.Close()
		return database.ApplyMigrations(ctx, db, []fw.MigrationSet{{Module: dblock.ModuleID, Files: dblock.Migrations()}},
			slog.New(slog.DiscardHandler))
	}))
}

func TestDatabaseDriverContract(t *testing.T) {
	t.Parallel()
	lockstest.Run(t, lockstest.Harness{New: func(t *testing.T) lockstest.Env {
		db, err := database.Open(t.Context(), "main", fwtest.NewDatabase(t).URL)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(db.Close)
		store := dblock.NewStore(db)
		return lockstest.Env{
			Lock: locks.New(store),
			Expire: func(t *testing.T, k locks.Key) {
				if err := store.ExpireNow(t.Context(), k.Stored()); err != nil {
					t.Fatal(err)
				}
			},
			Pass: func(_ *testing.T, d time.Duration) { time.Sleep(d) },
		}
	}})
}

func TestStoreFailureIsUnavailable(t *testing.T) {
	t.Parallel()
	db, err := database.Open(t.Context(), "main", fwtest.NewDatabase(t).URL)
	if err != nil {
		t.Fatal(err)
	}
	store := dblock.NewStore(db)
	db.Close()
	_, _, err = store.TryAcquire(t.Context(), "svc:x", "owner", 1000)
	if err == nil || !errorsIs(err, locks.ErrStoreUnavailable) {
		t.Fatalf("err %v, want ErrStoreUnavailable", err)
	}
}

func TestStoreWithoutDatabases(t *testing.T) {
	t.Parallel()
	_, err := dblock.Store(&database.Databases{})(t.Context(), nil)
	if err == nil || !strings.Contains(err.Error(), "no database instance is configured") {
		t.Errorf("%v", err)
	}
	_, err = dblock.Store(&database.Databases{}, dblock.Instance("nope"))(t.Context(), nil)
	if err == nil || !strings.Contains(err.Error(), "no Database instance named 'nope'") {
		t.Errorf("%v", err)
	}
}
