package usecase_test

import (
	"context"
	"errors"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/usecase/usecasetest"
)

// usecase.Statement (write-path contract section 7, amendment 2026-12-04): a framework module's
// own statement as a plan step, written in plan order in the attempt's transaction.

// rename is a statement that renames a thing and records how many rows it saw.
func rename(cx fw.Context, id, name string, seen *int64) usecase.Step {
	return usecase.Statement(cx, func(ctx context.Context, tx *database.Tx) error {
		tag, err := tx.Conn().Exec(ctx, "UPDATE things SET name = $2 WHERE id = $1 AND client_id = $3", id, name, cx.Client().String())
		*seen = tag.RowsAffected()
		return err
	})
}

func TestAStatementIsWrittenInPlanOrderAndCommitsWithTheChange(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	var before, after int64
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_stmt", name: "first"}
		return usecase.NewPlan(e.created(cx, t1),
			rename(cx, "thg_stmt", "too-early", &before), // the row does not exist yet
			usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}),
			rename(cx, "thg_stmt", "renamed", &after)), nil
	}})
	if _, err := d.Run(t.Context(), e.cx, cmd{}); err != nil {
		t.Fatal(err)
	}
	if before != 0 || after != 1 {
		t.Fatalf("the statements saw %d and %d rows, want 0 and 1", before, after)
	}
	if n := e.count(t, "SELECT count(*) FROM things WHERE id = 'thg_stmt' AND name = 'renamed'"); n != 1 {
		t.Errorf("%d renamed rows", n)
	}
	// the audit row names the aggregate, not the statement
	if n := e.count(t, "SELECT count(*) FROM outbox_messages WHERE type = 'AUDIT_LOG' AND payload LIKE '%thg_stmt%'"); n != 1 {
		t.Errorf("%d audit rows", n)
	}
}

func TestAPlanOfAnEventAndAStatementIsAllowed(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	seed := e.define(t, testCase{execute: e.insertPlan(thingRepo{})})
	if _, err := seed.Run(t.Context(), e.cx, cmd{Name: "old"}); err != nil {
		t.Fatal(err)
	}
	var seen int64
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, db database.Conn) (*usecase.Plan[thingEvent], error) {
		var id string
		if err := db.QueryRow(t.Context(), "SELECT id FROM things WHERE name = 'old'").Scan(&id); err != nil {
			return nil, err
		}
		return usecase.NewPlan(e.created(cx, thing{id: id}), rename(cx, id, "new", &seen)), nil
	}})
	if _, err := d.Run(t.Context(), e.cx, cmd{}); err != nil {
		t.Fatalf("a plan of an event and a statement: %v", err)
	}
	if seen != 1 || e.count(t, "SELECT count(*) FROM things WHERE name = 'new'") != 1 {
		t.Fatalf("saw %d rows", seen)
	}
}

func TestAMalformedStatementFailsTheRunAndWritesNothing(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	ran := false
	cases := map[string]struct {
		step func(cx fw.Context) usecase.Step
		code string
	}{
		"another client": {func(fw.Context) usecase.Step {
			return usecase.Statement(fw.ContextFor(fw.MustClientID("other")), func(context.Context, *database.Tx) error { ran = true; return nil })
		}, "CROSS_CLIENT_WRITE"},
		"the zero Context": {func(fw.Context) usecase.Step {
			return usecase.Statement(fw.Context{}, func(context.Context, *database.Tx) error { ran = true; return nil })
		}, "CROSS_CLIENT_WRITE"},
		"no function": {func(cx fw.Context) usecase.Step { return usecase.Statement(cx, nil) }, "INVALID_STATEMENT"},
	}
	for name, c := range cases {
		d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			t1 := thing{id: "thg_bad", name: name}
			return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}), c.step(cx)), nil
		}})
		_, err := d.Run(t.Context(), e.cx, cmd{})
		wantError(t, err, usecase.KindInternal, c.code)
	}
	if ran || e.count(t, "SELECT count(*) FROM things") != 0 || e.count(t, "SELECT count(*) FROM outbox_messages") != 0 {
		t.Fatal("a malformed statement's run wrote something")
	}
}

func TestAStatementsFailureIsClassifiedAndRollsTheRunBack(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	run := func(write func(ctx context.Context, tx *database.Tx) error) error {
		d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			t1 := thing{id: e.boot.Ids().Prefixed(fw.MustIDPrefix("thg")), name: c.Name}
			return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}), usecase.Statement(cx, write)), nil
		}})
		_, err := d.Run(t.Context(), e.cx, cmd{Name: "x"})
		return err
	}
	err := run(func(context.Context, *database.Tx) error { return errors.New("the module's statement failed") })
	wantError(t, err, usecase.KindInternal, "PERSIST")
	err = run(func(ctx context.Context, tx *database.Tx) error {
		_, err := tx.Conn().Exec(ctx, "INSERT INTO things (id, client_id, version, name) VALUES ('thg_dup', 'acme', 1, 'x')")
		return err
	})
	wantError(t, err, usecase.KindConflict, "UNIQUE_VIOLATION")
	if n := e.count(t, "SELECT count(*) FROM things"); n != 0 {
		t.Errorf("%d rows after two failed runs", n)
	}
}

func TestInAJoinedRunAStatementIsWrittenUnderTheSavepoint(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	var seen int64
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_joined_stmt", name: "joined"}
		return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}),
			rename(cx, "thg_joined_stmt", "joined-renamed", &seen)), nil
	}})
	tx, err := usecasetest.Begin(t.Context(), e.db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.RunJoined(t.Context(), e.cx, cmd{}, tx); err != nil {
		t.Fatal(err)
	}
	if seen != 1 || e.count(t, "SELECT count(*) FROM things") != 0 {
		t.Fatalf("saw %d rows; another connection must not see the row before the caller commits", seen)
	}
	if err := usecasetest.Commit(t.Context(), tx); err != nil {
		t.Fatal(err)
	}
	if n := e.count(t, "SELECT count(*) FROM things WHERE name = 'joined-renamed'"); n != 1 {
		t.Errorf("%d rows after the caller's commit", n)
	}
}
