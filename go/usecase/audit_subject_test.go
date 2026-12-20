package usecase_test

import (
	"context"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// The subject of the audit row (write-path contract section 7, amended 2026-12-20): the plan's first
// aggregate step wherever it sits; without one, the subject a module's statement names
// (usecase.StatementNaming); without that, the first event's subject.

// naming is a module statement that names subject and writes nothing.
func naming(cx fw.Context, typ, id string) usecase.Step {
	return usecase.StatementNaming(cx, usecase.Entity{Type: typ, ID: id}, func(context.Context, *database.Tx) error { return nil })
}

// auditSubjects returns "entityType/entityId" of every audit row, oldest first.
func (e *env) auditSubjects(t *testing.T) []string {
	t.Helper()
	rows, err := e.db.Pool().Query(t.Context(), `SELECT (payload::jsonb->>'entityType') || '/' || (payload::jsonb->>'entityId')
		FROM outbox_messages WHERE type = 'AUDIT_LOG' ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			t.Fatal(err)
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestAnAggregateIsTheAuditSubjectWhereverAModulesStatementSits(t *testing.T) {
	t.Parallel()
	orders := map[string]func(module, aggregate usecase.Step) []usecase.Step{
		"the module's statement first": func(m, a usecase.Step) []usecase.Step { return []usecase.Step{m, a} },
		"the aggregate first":          func(m, a usecase.Step) []usecase.Step { return []usecase.Step{a, m} },
	}
	for name, order := range orders {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			e := newEnv(t)
			d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
				t1 := thing{id: "thg_1", name: "bolt"}
				return usecase.NewPlan(e.created(cx, t1),
					order(naming(cx, "Run", "run_1"), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}))...), nil
			}})
			if _, err := d.Run(t.Context(), e.cx, cmd{}); err != nil {
				t.Fatal(err)
			}
			if got := e.auditSubjects(t); len(got) != 1 || got[0] != "Thing/thg_1" {
				t.Fatalf("audit subject %v, want the aggregate Thing/thg_1", got)
			}
		})
	}
}

func TestWithoutAnAggregateTheAuditSubjectIsTheOneAModulesStatementNames(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		return usecase.NewPlan(e.created(cx, thing{id: "thg_1"}),
			usecase.Statement(cx, func(context.Context, *database.Tx) error { return nil }), // names nothing
			naming(cx, "Run", "run_1"),
			naming(cx, "Run", "run_2")), nil // the first that names one is it
	}})
	if _, err := d.Run(t.Context(), e.cx, cmd{}); err != nil {
		t.Fatal(err)
	}
	if got := e.auditSubjects(t); len(got) != 1 || got[0] != "Run/run_1" {
		t.Fatalf("audit subject %v, want Run/run_1", got)
	}
}

func TestWithoutAnAggregateOrANamedSubjectTheAuditSubjectIsTheEvents(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		return usecase.NewPlan(e.created(cx, thing{id: "thg_1"}),
			usecase.Statement(cx, func(context.Context, *database.Tx) error { return nil })), nil
	}})
	if _, err := d.Run(t.Context(), e.cx, cmd{}); err != nil {
		t.Fatal(err)
	}
	// the event's subject is things.thing.thg_1: aggregate and id
	if got := e.auditSubjects(t); len(got) != 1 || got[0] != "thing/thg_1" {
		t.Fatalf("audit subject %v, want the event's thing/thg_1", got)
	}
}

func TestAnAppendMayStandBesideAStatementThatNamesTheSubjectButNotBesideOneThatDoesNot(t *testing.T) {
	t.Parallel()
	e := newJournalEnv(t)
	plan := func(module func(cx fw.Context) usecase.Step) *usecase.Defined[cmd, thingEvent] {
		return e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			return usecase.NewPlan(e.created(cx, thing{id: "thg_1"}),
				usecase.Append(entry{client: cx.Client(), thing: "thg_1", note: "line"}, journal{}),
				module(cx)), nil
		}})
	}
	_, err := plan(func(cx fw.Context) usecase.Step {
		return usecase.Statement(cx, func(context.Context, *database.Tx) error { return nil })
	}).Run(t.Context(), e.cx, cmd{})
	wantError(t, err, usecase.KindInternal, "APPEND_ONLY_PLAN")
	if got := e.journal(t); len(got) != 0 {
		t.Fatalf("the refused plan wrote %v", got)
	}

	if _, err := plan(func(cx fw.Context) usecase.Step { return naming(cx, "Run", "run_1") }).Run(t.Context(), e.cx, cmd{}); err != nil {
		t.Fatalf("an append beside a naming statement: %v", err)
	}
	if got := e.journal(t); len(got) != 1 {
		t.Fatalf("journal %v", got)
	}
	if got := e.auditSubjects(t); len(got) != 1 || got[0] != "Run/run_1" {
		t.Fatalf("audit subject %v, want Run/run_1", got)
	}
}

func TestANamingStatementWithoutATypeOrAnIDFailsTheRun(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	for name, subject := range map[string]usecase.Entity{"no type": {ID: "run_1"}, "no id": {Type: "Run"}} {
		d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			return usecase.NewPlan(e.created(cx, thing{id: "thg_1", name: name}),
				usecase.StatementNaming(cx, subject, func(context.Context, *database.Tx) error { return nil })), nil
		}})
		_, err := d.Run(t.Context(), e.cx, cmd{})
		wantError(t, err, usecase.KindInternal, "INVALID_STATEMENT")
	}
	if n := e.count(t, "SELECT count(*) FROM outbox_messages"); n != 0 {
		t.Fatalf("%d outbox rows after refused runs", n)
	}
}
