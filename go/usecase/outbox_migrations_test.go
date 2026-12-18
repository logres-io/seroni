package usecase_test

import (
	"log/slog"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/fwtest"
	"seroni.logres.io/go/usecase"
)

// V0005 builds the index the Logres outbox poller looks for, (created_at, id) WHERE status = 0,
// concurrently and outside a transaction; it is valid, and a second run changes nothing.
func TestTheOutboxMigrationsBuildTheValidPendingAgeIndex(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	db, err := database.Open(ctx, "main", fwtest.NewDatabase(t).URL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(db.Close)
	// The template database is migrated already: start from none of the outbox set.
	if _, err := db.Pool().Exec(ctx, "DROP TABLE outbox_messages; DELETE FROM fw_schema_history WHERE module = 'outbox'"); err != nil {
		t.Fatal(err)
	}
	sets := []fw.MigrationSet{{Module: usecase.OutboxModuleID, Files: usecase.OutboxMigrations()}}
	for run := range 2 {
		if err := database.ApplyMigrations(ctx, db, sets, slog.New(slog.DiscardHandler)); err != nil {
			t.Fatalf("run %d: %v", run+1, err)
		}
		var definition string
		var valid bool
		var indexes, versions int
		err := db.Pool().QueryRow(ctx, `SELECT pg_get_indexdef(i.indexrelid), i.indisvalid,
			(SELECT count(*) FROM pg_indexes WHERE tablename = 'outbox_messages'),
			(SELECT count(*) FROM fw_schema_history WHERE module = 'outbox')
			FROM pg_index i WHERE i.indexrelid = 'idx_outbox_messages_pending_age'::regclass`).
			Scan(&definition, &valid, &indexes, &versions)
		if err != nil {
			t.Fatalf("run %d: %v", run+1, err)
		}
		want := "CREATE INDEX idx_outbox_messages_pending_age ON public.outbox_messages USING btree (created_at, id) WHERE (status = 0)"
		if definition != want || !valid {
			t.Errorf("run %d: %q valid=%v, want %q, valid", run+1, definition, valid, want)
		}
		// The primary key, the three indexes of V0001 and this one; five files applied.
		if indexes != 5 || versions != 5 {
			t.Errorf("run %d: %d indexes on outbox_messages, %d history rows; want 5 and 5", run+1, indexes, versions)
		}
	}
}
