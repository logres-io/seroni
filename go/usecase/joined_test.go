package usecase_test

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/usecase/usecasetest"
)

// A joined run (write-path contract 4a, amended 2026-12-20): the reads of Load and Execute run on
// the caller's transaction, under the savepoint that wraps the whole attempt.

// rename is a use case that loads a thing through the connection it is handed and renames it.
func (e *env) rename(t *testing.T) *usecase.Defined[cmd, thingEvent] {
	t.Helper()
	return e.define(t, testCase{execute: func(ctx context.Context, cx fw.Context, c cmd, db database.Conn) (*usecase.Plan[thingEvent], error) {
		loaded, found, err := thingRepo{}.Find(ctx, db, cx.Client(), "thg_one")
		if err != nil {
			return nil, err
		}
		if !found {
			return nil, usecase.NotFound(usecase.MustErrorCode("THING_NOT_FOUND"), "No such thing.")
		}
		next := loaded.Get()
		next.name = c.Name
		return usecase.NewPlan(e.created(cx, next), usecase.Update(loaded.With(next), thingRepo{})), nil
	}})
}

func TestJoinedRunsReadWhatTheCallersTransactionWrote(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	create := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_one", name: c.Name}
		return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{})), nil
	}})
	rename := e.rename(t)
	err := usecasetest.InTx(t.Context(), e.db, func(tx *database.Tx) error {
		// the record is created in this transaction and not committed: the next run must find it
		if _, err := create.RunJoined(t.Context(), e.cx, cmd{Name: "first"}, tx); err != nil {
			return err
		}
		// each run finds the version the one before it left, so neither is stale
		if _, err := rename.RunJoined(t.Context(), e.cx, cmd{Name: "second"}, tx); err != nil {
			return err
		}
		_, err := rename.RunJoined(t.Context(), e.cx, cmd{Name: "third"}, tx)
		return err
	})
	if err != nil {
		t.Fatalf("three joined runs on one record in one transaction: %v", err)
	}
	var name string
	var version int64
	if err := e.db.QueryRow(t.Context(), "SELECT name, version FROM things WHERE id = 'thg_one'").Scan(&name, &version); err != nil {
		t.Fatal(err)
	}
	if name != "third" || version != 3 {
		t.Errorf("name %q version %d, want third 3", name, version)
	}
}

func TestAJoinedRunTakesNoSecondConnection(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	if _, err := e.db.Exec(t.Context(), "INSERT INTO things (id, client_id, version, name) VALUES ('thg_one', 'acme', 1, 'start')"); err != nil {
		t.Fatal(err)
	}
	rename := e.rename(t)
	tx, err := usecasetest.Begin(t.Context(), e.db)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = usecasetest.Rollback(context.WithoutCancel(t.Context()), tx) }()
	// every other connection of the pool is taken: a run that asked the pool for one would wait
	// until its context ended (the self-deadlock of a pool whose connections all hold a caller's
	// transaction)
	var held []*pgxpool.Conn
	defer func() {
		for _, c := range held {
			c.Release()
		}
	}()
	for range int(e.db.Pool().Config().MaxConns) - 1 {
		c, err := e.db.Pool().Acquire(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, c)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if _, err := rename.RunJoined(ctx, e.cx, cmd{Name: "renamed"}, tx); err != nil {
		t.Fatalf("a joined run with the pool exhausted: %v", err)
	}
}

func TestAFailedReadInAJoinedRunLeavesTheCallersTransactionUsable(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	broken := e.define(t, testCase{execute: func(ctx context.Context, _ fw.Context, _ cmd, db database.Conn) (*usecase.Plan[thingEvent], error) {
		var n int
		return nil, db.QueryRow(ctx, "SELECT 1/0").Scan(&n) // fails on the caller's connection
	}})
	create := e.define(t, testCase{execute: e.insertPlan(thingRepo{})})
	err := usecasetest.InTx(t.Context(), e.db, func(tx *database.Tx) error {
		if _, err := tx.Conn().Exec(t.Context(), "INSERT INTO things (id, client_id, version, name) VALUES ('thg_mine', 'acme', 1, 'callers')"); err != nil {
			return err
		}
		_, err := broken.RunJoined(t.Context(), e.cx, cmd{Name: "broken"}, tx)
		wantError(t, err, usecase.KindInternal, "EXECUTE")
		// the failed statement was rolled back to the savepoint: the transaction is not aborted
		_, err = create.RunJoined(t.Context(), e.cx, cmd{Name: "after"}, tx)
		return err
	})
	if err != nil {
		t.Fatalf("the caller's transaction after a failed read: %v", err)
	}
	if n := e.count(t, "SELECT count(*) FROM things WHERE name IN ('callers', 'after')"); n != 2 {
		t.Errorf("%d rows, want the caller's and the follow-up's", n)
	}
}

func TestAJoinedRunThatChangesNothingLeavesTheCallersTransactionUsable(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	nothing := e.define(t, testCase{execute: func(context.Context, fw.Context, cmd, database.Conn) (*usecase.Plan[thingEvent], error) {
		return usecase.NoChangeBecause[thingEvent]("already done"), nil
	}})
	create := e.define(t, testCase{execute: e.insertPlan(thingRepo{})})
	err := usecasetest.InTx(t.Context(), e.db, func(tx *database.Tx) error {
		done, err := nothing.RunJoined(t.Context(), e.cx, cmd{Name: "nothing"}, tx)
		if err != nil {
			return err
		}
		if done.Changed() || done.NoChangeReason() != "already done" {
			t.Errorf("changed %v reason %q", done.Changed(), done.NoChangeReason())
		}
		_, err = create.RunJoined(t.Context(), e.cx, cmd{Name: "after"}, tx)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if n := e.count(t, "SELECT count(*) FROM things WHERE name = 'after'"); n != 1 {
		t.Errorf("%d rows", n)
	}
}

// A transaction's connection runs statements and cannot end the transaction: it is not the pgx
// transaction behind an interface.
func TestATransactionsConnectionCannotEndTheTransaction(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	err := usecasetest.InTx(t.Context(), e.db, func(tx *database.Tx) error {
		var conn any = tx.Conn()
		if _, ok := conn.(pgx.Tx); ok {
			t.Error("tx.Conn() is a pgx.Tx: Commit and Rollback are reachable")
		}
		if _, ok := conn.(interface{ Commit(context.Context) error }); ok {
			t.Error("tx.Conn() has Commit")
		}
		if _, ok := conn.(interface{ Rollback(context.Context) error }); ok {
			t.Error("tx.Conn() has Rollback")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Only a transaction whose commit runs the after-commit functions may be joined: a framework helper
// that hands application code one it began any other way is refused, loudly, at the first joined run.
func TestAJoinedRunRefusesATransactionThatCannotRunAfterCommitFunctions(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	create := e.define(t, testCase{execute: e.insertPlan(thingRepo{})})
	raw, err := e.db.Pool().Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = raw.Rollback(context.WithoutCancel(t.Context())) }()
	_, err = create.RunJoined(t.Context(), e.cx, cmd{Name: "refused"}, dbtx.New(raw))
	wantError(t, err, usecase.KindInternal, "BEGIN")
	if !strings.Contains(e.logs.String(), "BUG: RunJoined on a transaction that does not run after-commit functions") {
		t.Errorf("logs:\n%s", e.logs.String())
	}
}
