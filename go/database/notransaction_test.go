package database_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

// historyVersions lists the versions of module m in fw_schema_history.
func historyVersions(t *testing.T, db *database.DB, module string) []int {
	t.Helper()
	rows, err := db.Pool().Query(t.Context(), "SELECT version FROM fw_schema_history WHERE module = $1 ORDER BY version", module)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []int
	for rows.Next() {
		var v int
		if err := rows.Scan(&v); err != nil {
			t.Fatal(err)
		}
		out = append(out, v)
	}
	return out
}

// indexValid reports whether the index exists and, if so, whether it is valid.
func indexValid(t *testing.T, db *database.DB, name string) (exists, valid bool) {
	t.Helper()
	err := db.Pool().QueryRow(t.Context(),
		"SELECT count(*) > 0, coalesce(bool_and(indisvalid), false) FROM pg_index WHERE indexrelid = to_regclass($1)", name).
		Scan(&exists, &valid)
	if err != nil {
		t.Fatal(err)
	}
	return exists, valid
}

const createT = "CREATE TABLE t (id int); INSERT INTO t SELECT generate_series(1, 100);"

func TestAFileMarkedNoTransactionRunsOutsideOne(t *testing.T) {
	t.Parallel()
	db := open(t)
	sets := []fw.MigrationSet{set("m", map[string]string{
		"V1__create_t.sql": createT,
		// CRLF line ends and trailing blanks on the marker line are allowed.
		"V2__index_t.sql": database.NoTransactionMarker + " \r\n-- built while t is written\r\n" +
			"CREATE INDEX CONCURRENTLY IF NOT EXISTS t_id ON t (id);\r\n",
	})}
	for range 2 { // the second run applies nothing
		if err := database.ApplyMigrations(t.Context(), db, sets, quiet); err != nil {
			t.Fatal(err)
		}
	}
	if exists, valid := indexValid(t, db, "t_id"); !exists || !valid {
		t.Errorf("t_id exists=%v valid=%v, want a valid index", exists, valid)
	}
	if got := historyVersions(t, db, "m"); len(got) != 2 {
		t.Errorf("history %v, want versions 1 and 2", got)
	}
}

func TestWithoutTheMarkerOnTheFirstLineTheFileRunsInATransaction(t *testing.T) {
	t.Parallel()
	for name, body := range map[string]string{
		"no marker":              "CREATE INDEX CONCURRENTLY t_id ON t (id)",
		"marker on line two":     "-- the index\n" + database.NoTransactionMarker + "\nCREATE INDEX CONCURRENTLY t_id ON t (id)",
		"marker without a space": "--no-transaction\nCREATE INDEX CONCURRENTLY t_id ON t (id)",
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			db := open(t)
			err := database.ApplyMigrations(t.Context(), db, []fw.MigrationSet{set("m", map[string]string{
				"V1__create_t.sql": createT, "V2__index_t.sql": body,
			})}, quiet)
			if text := problems(t, err); !strings.Contains(text, "key 'V2__index_t.sql': migration failed and was rolled back: ") ||
				!strings.Contains(text, "cannot run inside a transaction block") {
				t.Errorf("problems: %s", text)
			}
		})
	}
}

// A concurrent build that fails leaves an INVALID index, and IF NOT EXISTS passes over it on the
// next run: the runner names it and does not record the file until it is dropped.
func TestAnInvalidIndexIsReportedAndTheFileIsNotRecorded(t *testing.T) {
	t.Parallel()
	db := open(t)
	sets := []fw.MigrationSet{set("m", map[string]string{
		"V1__create_t.sql": createT + " INSERT INTO t VALUES (7);", // 7 twice: the unique build fails
		"V2__unique_t.sql": database.NoTransactionMarker + "\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS t_unique ON t (id)",
	})}
	ctx := t.Context()

	err := database.ApplyMigrations(ctx, db, sets, quiet)
	if text := problems(t, err); !strings.Contains(text,
		"key 'V2__unique_t.sql': migration failed; it ran outside a transaction, so nothing was rolled back: ") {
		t.Errorf("first run: %s", text)
	}
	if exists, valid := indexValid(t, db, "t_unique"); !exists || valid {
		t.Fatalf("t_unique exists=%v valid=%v, want the INVALID index the failed build leaves", exists, valid)
	}

	err = database.ApplyMigrations(ctx, db, sets, quiet)
	want := "key 'V2__unique_t.sql': INVALID index t_unique: a CREATE INDEX CONCURRENTLY that failed or was cancelled leaves one, " +
		"and IF NOT EXISTS passes over it. The file is not recorded as applied; run DROP INDEX CONCURRENTLY t_unique; and start again"
	if text := problems(t, err); !strings.Contains(text, want) {
		t.Errorf("second run:\n%s\nwant %q", text, want)
	}
	if got := historyVersions(t, db, "m"); len(got) != 1 {
		t.Errorf("history %v, want only version 1", got)
	}

	// The operator's fix: drop the index (and here, the duplicate), then start again.
	if _, err := db.Pool().Exec(ctx, "DROP INDEX CONCURRENTLY t_unique"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Pool().Exec(ctx, "DELETE FROM t WHERE ctid = (SELECT max(ctid) FROM t WHERE id = 7)"); err != nil {
		t.Fatal(err)
	}
	if err := database.ApplyMigrations(ctx, db, sets, quiet); err != nil {
		t.Fatal(err)
	}
	if exists, valid := indexValid(t, db, "t_unique"); !exists || !valid {
		t.Errorf("t_unique exists=%v valid=%v after the fix", exists, valid)
	}
	if got := historyVersions(t, db, "m"); len(got) != 2 {
		t.Errorf("history %v, want versions 1 and 2", got)
	}
}

// A runner that waits for the advisory lock holds no snapshot while it waits, so a concurrent
// index build of the lock's holder does not wait for it. Waiting in pg_advisory_lock would: the
// deadlock detector then ends the build or the waiting runner.
func TestARunnerWaitingForTheLockDoesNotHoldUpAConcurrentIndexBuild(t *testing.T) {
	t.Parallel()
	db := open(t)
	ctx := t.Context()
	holder, err := db.Pool().Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Release()
	if _, err := holder.Exec(ctx, createT); err != nil {
		t.Fatal(err)
	}
	if _, err := holder.Exec(ctx, "SELECT pg_advisory_lock($1)", database.AdvisoryLockKey); err != nil {
		t.Fatal(err)
	}

	done := make(chan error, 1)
	go func() {
		done <- database.ApplyMigrations(ctx, db, []fw.MigrationSet{set("m", map[string]string{"V1__create_u.sql": "CREATE TABLE u (id int)"})}, quiet)
	}()
	time.Sleep(500 * time.Millisecond) // the runner is waiting for the lock

	build, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if _, err := holder.Exec(build, "CREATE INDEX CONCURRENTLY t_id ON t (id)"); err != nil {
		t.Fatalf("the concurrent build while a runner waits: %v", err)
	}
	select {
	case err := <-done:
		t.Fatalf("the runner did not wait for the lock: %v", err)
	default:
	}
	if _, err := holder.Exec(ctx, "SELECT pg_advisory_unlock($1)", database.AdvisoryLockKey); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatalf("the runner after the lock was released: %v", err)
	}
	if exists, valid := indexValid(t, db, "t_id"); !exists || !valid {
		t.Errorf("t_id exists=%v valid=%v", exists, valid)
	}
}
