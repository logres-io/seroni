package flagsdb_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/flags/flagsdb"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
)

func TestMain(m *testing.M) {
	fwtest.Main(m, fwtest.Template(func(ctx context.Context, url string) error {
		db, err := database.Open(ctx, "main", url)
		if err != nil {
			return err
		}
		defer db.Close()
		return database.ApplyMigrations(ctx, db, []fw.MigrationSet{
			{Module: flagsdb.ModuleID, Files: flagsdb.Migrations()},
		}, slog.New(slog.DiscardHandler))
	}))
}

func TestPostgresStoreSyncOverridesOrphansAndNotify(t *testing.T) {
	ctx := t.Context()
	pg := fwtest.NewDatabase(t)
	db, err := database.Open(ctx, "main", pg.URL)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(db.Close)

	flagSamples := flags.Bool("samples.enabled", false).
		Description("Enable sample generator").
		Lifecycle(flags.LifecyclePermanent).
		Governance(flags.GovernanceOperatorsOnly)
	flagHaulLink := flags.Bool("haul-link.auto-dispatch", false).
		Governance(flags.GovernanceClientManaged)

	store := flagsdb.NewStore(db, fw.SystemClock())
	if err := store.SyncDefinitions(ctx, []flags.Definition{flagSamples.Definition(), flagHaulLink.Definition()}); err != nil {
		t.Fatalf("SyncDefinitions: %v", err)
	}

	// Start two independent Flags instances on the same database to prove LISTEN/NOTIFY invalidation.
	ev1, err := flags.New([]flags.Definition{flagSamples.Definition(), flagHaulLink.Definition()}, store,
		flags.WithManager(store), flags.WithPollInterval(10*time.Minute))
	if err != nil {
		t.Fatalf("New ev1: %v", err)
	}
	ev2, err := flags.New([]flags.Definition{flagSamples.Definition(), flagHaulLink.Definition()}, store,
		flags.WithManager(store), flags.WithPollInterval(10*time.Minute))
	if err != nil {
		t.Fatalf("New ev2: %v", err)
	}
	if err := ev1.Refresh(ctx); err != nil {
		t.Fatalf("ev1 refresh: %v", err)
	}
	if err := ev2.Refresh(ctx); err != nil {
		t.Fatalf("ev2 refresh: %v", err)
	}
	ev2.Start(ctx)
	t.Cleanup(func() { _ = ev2.Stop(context.Background()) })

	// Give ev2 a brief moment to establish LISTEN before writing.
	time.Sleep(100 * time.Millisecond)

	acme := fw.MustClientID("acme")
	beta := fw.MustClientID("beta")
	opCtx := fw.ContextFor(fw.PlatformClient).WithPrincipal(fw.MustPrincipalID("prn_op")).WithTier(fw.TierAnchor)

	if _, err := store.SetClientOverride(ctx, opCtx, flagSamples.Key(), acme.String(), flags.ClientOverrideInput{
		Value: true, SetValue: true,
	}); err != nil {
		t.Fatalf("SetClientOverride: %v", err)
	}

	// ev2 should see acme=true within 1s via NOTIFY (poll interval is 10m).
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if ev2.Enabled(fw.ContextFor(acme), flagSamples) {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !ev2.Enabled(fw.ContextFor(acme), flagSamples) {
		t.Fatal("ev2 did not receive NOTIFY update for acme within 2s")
	}
	if ev2.Enabled(fw.ContextFor(beta), flagSamples) {
		t.Fatal("client isolation violated: beta should remain false")
	}

	// Re-sync without flagHaulLink -> existing overrides on flagSamples preserved; flagHaulLink marked orphaned.
	if err := store.SyncDefinitions(ctx, []flags.Definition{flagSamples.Definition()}); err != nil {
		t.Fatalf("second SyncDefinitions: %v", err)
	}
	gotSamples, err := store.GetFlag(ctx, flagSamples.Key())
	if err != nil {
		t.Fatalf("GetFlag samples: %v", err)
	}
	if gotSamples.State.ClientOverrides[acme.String()].Value != true {
		t.Fatalf("re-sync wiped client override: %+v", gotSamples.State.ClientOverrides)
	}
	gotOrphan, err := store.GetFlag(ctx, flagHaulLink.Key())
	if err != nil {
		t.Fatalf("GetFlag orphan: %v", err)
	}
	if gotOrphan.InCode {
		t.Fatal("expected removed flag to be marked in_code=false")
	}
	if err := store.DeleteOrphan(ctx, opCtx, flagHaulLink.Key()); err != nil {
		t.Fatalf("DeleteOrphan: %v", err)
	}
	if err := store.DeleteOrphan(ctx, opCtx, flagSamples.Key()); err == nil {
		t.Fatal("expected refusing DeleteOrphan on active in-code flag")
	}
}
