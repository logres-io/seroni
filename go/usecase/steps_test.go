package usecase_test

import (
	"context"
	"slices"
	"testing"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/usecase"
)

// usecase.Steps: one value that stands for several steps, put in its place by NewPlan; and
// OutboxWriter.WriteItem, the row of an ItemStep written in a transaction the caller owns.

func TestAGroupOfStepsIsWrittenInItsPlace(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	var order []string
	note := func(s string) usecase.Step {
		return usecase.AfterCommit(func(context.Context) { order = append(order, s) })
	}
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_group", name: "group"}
		return usecase.NewPlan(e.created(cx, t1),
			note("a"),
			usecase.Steps(usecase.ItemStep(usecase.OutboxItem{Type: usecase.OutboxMail, ID: "0ABCDEFGHJKMM", Payload: "{}"}, nil),
				usecase.Steps(note("b"), note("c"))),
			usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}),
			note("d")), nil
	}})
	if _, err := d.Run(t.Context(), e.cx, cmd{}); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(order, []string{"a", "b", "c", "d"}) {
		t.Errorf("after-commit order %v", order)
	}
	if n := e.count(t, "SELECT count(*) FROM outbox_messages WHERE type = 'MAIL' AND id = '0ABCDEFGHJKMM' AND client_id = 'acme'"); n != 1 {
		t.Errorf("%d MAIL rows", n)
	}
}

func TestANilStepInAGroupIsRefusedLikeAnyNilStep(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		return usecase.NewPlan(e.created(cx, thing{id: "thg_nil"}), usecase.Steps(nil)), nil
	}})
	_, err := d.Run(t.Context(), e.cx, cmd{})
	wantError(t, err, usecase.KindInternal, "EXECUTE")
}

func TestWriteItemWritesTheRowOfAnItemInTheCallersTransaction(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	w := usecase.NewOutboxWriter(e.boot.Ids(), e.boot.Clock())
	item := usecase.OutboxItem{Type: usecase.OutboxMail, ID: "0ABCDEFGHJKMW", Payload: `{"id":"0ABCDEFGHJKMW"}`}
	if err := pgx.BeginFunc(t.Context(), e.db.Pool(), func(tx pgx.Tx) error {
		return w.WriteItem(t.Context(), dbtx.New(tx), e.cx, item)
	}); err != nil {
		t.Fatal(err)
	}
	if n := e.count(t, "SELECT count(*) FROM outbox_messages WHERE id = '0ABCDEFGHJKMW' AND type = 'MAIL' AND client_id = 'acme' AND message_group IS NULL"); n != 1 {
		t.Fatalf("%d rows", n)
	}
	for name, bad := range map[string]usecase.OutboxItem{
		"unknown type": {Type: "NOTICE", ID: "x1", Payload: "{}"},
		"no id":        {Type: usecase.OutboxMail, Payload: "{}"},
		"no payload":   {Type: usecase.OutboxMail, ID: "x2"},
	} {
		if err := pgx.BeginFunc(t.Context(), e.db.Pool(), func(tx pgx.Tx) error {
			return w.WriteItem(t.Context(), dbtx.New(tx), e.cx, bad)
		}); err == nil {
			t.Errorf("%s: written", name)
		}
	}
	if err := w.WriteItem(t.Context(), nil, e.cx, item); err == nil {
		t.Error("no transaction: written")
	}
	if err := pgx.BeginFunc(t.Context(), e.db.Pool(), func(tx pgx.Tx) error {
		return w.WriteItem(t.Context(), dbtx.New(tx), fw.Context{}, item)
	}); err == nil {
		t.Error("the zero Context: written")
	}
}
