package usecase_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/usecase/usecasetest"
)

// usecase.AfterCommit (write-path contract section 7, amendment 2026-12-04): a step that writes
// nothing and runs a function once the run's writes are committed.

// runKey marks the context a run was given.
type runKey struct{}

func TestAnAfterCommitFunctionRunsOnceAfterTheCommitInPlanOrder(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	var order []string
	seenCommitted := -1
	var seenValue any
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_after", name: "after"}
		return usecase.NewPlan(e.created(cx, t1),
			usecase.AfterCommit(func(ctx context.Context) {
				seenValue = ctx.Value(runKey{}) // the run's own context
				order = append(order, "first")
				// another connection already sees the row: the function runs after the commit
				seenCommitted = e.count(t, "SELECT count(*) FROM things WHERE id = 'thg_after'")
			}),
			usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}),
			usecase.AfterCommit(nil), // does nothing
			usecase.AfterCommit(func(context.Context) { order = append(order, "second") }),
		), nil
	}})
	if _, err := d.Run(context.WithValue(t.Context(), runKey{}, "the run's"), e.cx, cmd{}); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(order, []string{"first", "second"}) || seenCommitted != 1 || seenValue != "the run's" {
		t.Fatalf("ran %v, saw %d committed rows, context value %v", order, seenCommitted, seenValue)
	}
}

func TestAnAfterCommitFunctionDoesNotRunWhenTheRunFails(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	if _, err := e.define(t, testCase{execute: e.insertPlan(thingRepo{})}).Run(t.Context(), e.cx, cmd{Name: "taken"}); err != nil {
		t.Fatal(err)
	}
	var ran atomic.Int32
	insertAgain := func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: e.boot.Ids().Prefixed(fw.MustIDPrefix("thg")), name: c.Name}
		return usecase.NewPlan(e.created(cx, t1), usecase.AfterCommit(func(context.Context) { ran.Add(1) }),
			usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{})), nil
	}
	// the insert is written, then the transaction rolls back on the unique violation
	_, err := e.define(t, testCase{execute: insertAgain}).Run(t.Context(), e.cx, cmd{Name: "taken"})
	wantError(t, err, usecase.KindConflict, "UNIQUE_VIOLATION")
	if ran.Load() != 0 {
		t.Errorf("the function ran %d times for a rolled-back run", ran.Load())
	}
}

func TestAnAfterCommitFunctionRunsOnceAcrossAConflictRetry(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	if _, err := e.define(t, testCase{execute: e.insertPlan(thingRepo{})}).Run(t.Context(), e.cx, cmd{Name: "v1"}); err != nil {
		t.Fatal(err)
	}
	var id string
	if err := e.db.Pool().QueryRow(t.Context(), "SELECT id FROM things").Scan(&id); err != nil {
		t.Fatal(err)
	}
	var attempts, ran atomic.Int32
	var ranOnAttempt int32
	rename := testCase{attempts: &attempts, execute: func(ctx context.Context, cx fw.Context, c cmd, db database.Conn) (*usecase.Plan[thingEvent], error) {
		loaded, found, err := thingRepo{}.Find(ctx, db, cx.Client(), id)
		if err != nil || !found {
			return nil, errors.New("not found")
		}
		attempt := attempts.Load()
		if attempt == 1 { // someone else commits between the load and the write
			if _, err := db.Exec(ctx, "UPDATE things SET version = version + 1 WHERE id = $1", id); err != nil {
				return nil, err
			}
		}
		changed := loaded.Get()
		changed.name = c.Name
		return usecase.NewPlan(e.created(cx, changed),
			usecase.AfterCommit(func(context.Context) { ran.Add(1); ranOnAttempt = attempt }),
			usecase.Update(loaded.With(changed), thingRepo{})), nil
	}}
	retry, err := usecase.Retry(3, time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.define(t, rename, usecase.WithConflictPolicy(retry)).Run(t.Context(), e.cx, cmd{Name: "v2"}); err != nil {
		t.Fatal(err)
	}
	if attempts.Load() != 2 || ran.Load() != 1 || ranOnAttempt != 2 {
		t.Fatalf("%d attempts; the function ran %d times, last for attempt %d", attempts.Load(), ran.Load(), ranOnAttempt)
	}
}

func TestAPlanOfAnEventAndAnAfterCommitStepIsNotAppendsOnly(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	ran := false
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		return usecase.NewPlan(e.created(cx, thing{id: "thg_note"}), usecase.AfterCommit(func(context.Context) { ran = true })), nil
	}})
	if _, err := d.Run(t.Context(), e.cx, cmd{}); err != nil || !ran {
		t.Fatalf("err %v, ran %v", err, ran)
	}
	if n := e.count(t, "SELECT count(*) FROM outbox_messages WHERE type = 'EVENT'"); n != 1 {
		t.Errorf("%d events", n)
	}
}

func TestAPanicInAnAfterCommitFunctionIsLoggedAndTheRunStaysCommitted(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	later := false
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_panic", name: "panic"}
		return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}),
			usecase.AfterCommit(func(context.Context) { panic("boom") }),
			usecase.AfterCommit(func(context.Context) { later = true })), nil
	}})
	if _, err := d.Run(t.Context(), e.cx, cmd{}); err != nil {
		t.Fatalf("a committed run failed: %v", err)
	}
	if !later || !strings.Contains(e.logs.String(), "an after-commit function panicked") || !strings.Contains(e.logs.String(), "aftercommit_test.go") {
		t.Errorf("later %v, logs:\n%s", later, e.logs.String())
	}
	if n := e.count(t, "SELECT count(*) FROM things WHERE id = 'thg_panic'"); n != 1 {
		t.Errorf("%d rows", n)
	}
}

func TestInAJoinedRunAnAfterCommitFunctionRunsAfterTheCallersCommit(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	var ran atomic.Int32
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_" + c.Name, name: c.Name}
		return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}),
			usecase.AfterCommit(func(context.Context) {
				// the caller's commit is done: another connection sees the row
				if e.count(t, "SELECT count(*) FROM things WHERE id = 'thg_"+c.Name+"'") != 1 {
					t.Errorf("the after-commit function of %s ran before the caller's commit", c.Name)
				}
				ran.Add(1)
			})), nil
	}})
	tx, err := usecasetest.Begin(t.Context(), e.db)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = usecasetest.Rollback(context.WithoutCancel(t.Context()), tx) }()
	if _, err := d.RunJoined(t.Context(), e.cx, cmd{Name: "joined"}, tx); err != nil {
		t.Fatal(err)
	}
	// the savepoint is released and the caller has not committed: nothing has run (write-path
	// contract section 7, amended 2026-12-20)
	if ran.Load() != 0 {
		t.Fatalf("ran %d times before the caller's commit", ran.Load())
	}
	// a joined run that fails is rolled back to its savepoint and leaves nothing to run
	if _, err := d.RunJoined(t.Context(), e.cx, cmd{Name: "joined"}, tx); err == nil {
		t.Fatal("the second insert of one id succeeded")
	}
	if _, err := d.RunJoined(t.Context(), e.cx, cmd{Name: "second"}, tx); err != nil {
		t.Fatal(err)
	}
	if err := usecasetest.Commit(t.Context(), tx); err != nil {
		t.Fatal(err)
	}
	// once each for the two runs that were applied, none for the one rolled back to its savepoint
	if ran.Load() != 2 {
		t.Errorf("ran %d times after the caller's commit, want 2", ran.Load())
	}
}

func TestAJoinedRunsAfterCommitFunctionNeverRunsWhenTheCallerRollsBack(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	var ran atomic.Int32
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_" + c.Name, name: c.Name}
		return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}),
			usecase.AfterCommit(func(context.Context) { ran.Add(1) })), nil
	}})
	// the caller's work fails after the use case was applied: InTx rolls back
	undone := errors.New("the caller's work failed")
	err := usecasetest.InTx(t.Context(), e.db, func(tx *database.Tx) error {
		if _, err := d.RunJoined(t.Context(), e.cx, cmd{Name: "undone"}, tx); err != nil {
			return err
		}
		return undone
	})
	if !errors.Is(err, undone) {
		t.Fatal(err)
	}
	if ran.Load() != 0 || e.count(t, "SELECT count(*) FROM things WHERE id = 'thg_undone'") != 0 {
		t.Fatalf("ran %d times for a transaction that rolled back", ran.Load())
	}
}
