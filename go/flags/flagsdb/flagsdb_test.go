package flagsdb_test

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/flags/flagsdb"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/usecase"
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
			{Module: "outbox", Files: usecase.OutboxMigrations()},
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

func openStore(t *testing.T) (*database.DB, *flagsdb.Store) {
	t.Helper()
	db, err := database.Open(t.Context(), "main", fwtest.NewDatabase(t).URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	clock := fw.SystemClock()
	store := flagsdb.NewStore(db, clock).WithAudit(fw.NewIds(clock), "orders")
	defs := []flags.Definition{
		flags.Bool("orders.photos", false).Governance(flags.GovernanceClientManaged).Definition(),
		flags.Bool("orders.archive", false).Definition(),
	}
	if err := store.SyncDefinitions(t.Context(), defs); err != nil {
		t.Fatal(err)
	}
	return db, store
}

var (
	operator = fw.ContextFor(fw.PlatformClient).WithPrincipal(fw.MustPrincipalID("prn_op")).WithTier(fw.TierAnchor)
	theirs   = fw.ContextFor(fw.MustClientID("acme")).WithPrincipal(fw.MustPrincipalID("prn_acme"))
)

func auditRows(t *testing.T, db *database.DB) []string {
	t.Helper()
	rows, err := db.Query(t.Context(), `SELECT concat_ws(' ', p->>'entityType', p->>'entityId', p->>'operation', p->>'principalId',
  p->>'applicationCode', coalesce(p->>'clientCode', '-'), coalesce(p->>'operationData', '-'))
  FROM (SELECT id, payload::jsonb AS p FROM outbox_messages WHERE type = 'AUDIT_LOG') x ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	got, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return got
}

func TestEveryChangeWritesItsAuditRow(t *testing.T) {
	ctx := t.Context()
	db, store := openStore(t)
	yes := true
	steps := []func() error{
		func() error {
			_, err := store.UpdateFlag(ctx, operator, "orders.photos", flags.UpdateFlagInput{Killed: &yes, SetDefault: true, DefaultValue: true})
			return err
		},
		func() error {
			_, err := store.UpdateFlag(ctx, operator, "orders.photos", flags.UpdateFlagInput{ClearDefault: true})
			return err
		},
		func() error {
			_, err := store.SetClientOverride(ctx, theirs, "orders.photos", "acme", flags.ClientOverrideInput{SetValue: true, Value: true, AsClient: true})
			return err
		},
		func() error {
			_, err := store.SetClientOverride(ctx, operator, "orders.photos", "acme", flags.ClientOverrideInput{Locked: &yes})
			return err
		},
		func() error {
			_, err := store.DeleteClientOverride(ctx, operator, "orders.photos", "acme", flags.DeleteOverrideInput{})
			return err
		},
		func() error {
			return store.SyncDefinitions(ctx, []flags.Definition{flags.Bool("orders.archive", false).Definition()})
		},
		func() error { return store.DeleteOrphan(ctx, operator, "orders.photos") },
	}
	for i, step := range steps {
		if err := step(); err != nil {
			t.Fatalf("step %d: %v", i, err)
		}
	}
	want := []string{
		`FeatureFlag orders.photos UpdateFeatureFlag prn_op orders - {"killed":true,"defaultOverride":true}`,
		`FeatureFlag orders.photos UpdateFeatureFlag prn_op orders - {"defaultOverride":null}`,
		`FeatureFlag orders.photos SetFeatureFlagClientOverride prn_acme orders acme {"clientId":"acme","value":true}`,
		`FeatureFlag orders.photos SetFeatureFlagClientOverride prn_op orders - {"clientId":"acme","locked":true}`,
		`FeatureFlag orders.photos DeleteFeatureFlagClientOverride prn_op orders - {"clientId":"acme"}`,
		`FeatureFlag orders.photos DeleteFeatureFlag prn_op orders - -`,
	}
	if got := auditRows(t, db); !slices.Equal(got, want) {
		t.Fatalf("audit rows:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}

	// No audit row, no change.
	if _, err := db.Exec(ctx, "ALTER TABLE outbox_messages RENAME TO hidden"); err != nil {
		t.Fatal(err)
	}
	if _, err := store.UpdateFlag(ctx, operator, "orders.archive", flags.UpdateFlagInput{Killed: &yes}); err == nil {
		t.Fatal("a change whose audit row cannot be written must fail")
	}
	if mf, err := store.GetFlag(ctx, "orders.archive"); err != nil || mf.State.Killed {
		t.Fatalf("the change stayed without its audit row: %+v, %v", mf.State, err)
	}
}

// An operator's lock is set while a client's change waits for the flag: the change must see it.
func TestALockSetAtTheSameMomentIsNotPassed(t *testing.T) {
	ctx := t.Context()
	db, store := openStore(t)
	if _, err := store.SetClientOverride(ctx, theirs, "orders.archive", "acme", flags.ClientOverrideInput{SetValue: true, Value: true, AsClient: true}); !errors.Is(err, flags.ErrOperatorsOnly) {
		t.Fatalf("an operators' flag: %v", err)
	}
	if _, err := store.SetClientOverride(ctx, operator, "orders.photos", "acme", flags.ClientOverrideInput{SetValue: true, Value: false}); err != nil {
		t.Fatal(err)
	}
	tx, err := db.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM fw_feature_flags WHERE flag_key = 'orders.photos' FOR UPDATE`); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `UPDATE fw_feature_flag_overrides SET locked = TRUE WHERE flag_key = 'orders.photos'`); err != nil {
		t.Fatal(err)
	}
	refused := make(chan error, 2)
	go func() {
		_, err := store.SetClientOverride(ctx, theirs, "orders.photos", "acme", flags.ClientOverrideInput{SetValue: true, Value: true, AsClient: true})
		refused <- err
	}()
	go func() {
		_, err := store.DeleteClientOverride(ctx, theirs, "orders.photos", "acme", flags.DeleteOverrideInput{AsClient: true})
		refused <- err
	}()
	for waiting := 0; waiting < 2; time.Sleep(10 * time.Millisecond) {
		if err := db.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := <-refused; !errors.Is(err, flags.ErrLocked) {
			t.Fatalf("the lock was passed: %v", err)
		}
	}
}
