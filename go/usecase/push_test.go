package usecase_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// usecase.Push (push contract section 2 and section 18): a PUSH row of the application's outbox
// written in the attempt's transaction, in plan order, for the Context's client; not an event;
// nothing from a failed attempt; the platform's outbox processor wakes on commit.

func TestInvalidPushFailsTheRunAsInvalidPush(t *testing.T) {
	t.Parallel()
	e := newEnv(t, usecase.WithPushMaxDataBytes(12))
	for name, step := range map[string]usecase.Step{
		"topic":     usecase.Push("Test:thing", "thing.created", map[string]any{}),
		"type":      usecase.Push("test:thing", "reset", map[string]any{}),
		"not json":  usecase.Push("test:thing", "thing.created", []byte("{")),
		"not obj":   usecase.Push("test:thing", "thing.created", []int{1}),
		"too large": usecase.Push("test:thing", "thing.created", map[string]any{"name": "thirteen"}),
	} {
		d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			t1 := thing{id: "thg_" + c.Name, name: c.Name}
			return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}), step), nil
		}})
		_, err := d.Run(t.Context(), e.cx, cmd{Name: "x"})
		if ue, ok := usecase.AsError(err); !ok || ue.Kind() != usecase.KindInternal || ue.Code() != "INVALID_PUSH" {
			t.Errorf("%s: %v, want INTERNAL / INVALID_PUSH", name, err)
		}
	}
	if n := e.count(t, "SELECT count(*) FROM things"); n != 0 {
		t.Errorf("an invalid push is refused before the transaction: %d things", n)
	}
}

func TestPushFailureHasTheStepCodePush(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_np", name: c.Name}
		return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}),
			usecase.Push("test:thing:thg_np", "thing.created", map[string]any{})), nil
	}})
	// a PUSH row the outbox refuses
	if _, err := e.db.Pool().Exec(t.Context(), `CREATE FUNCTION refuse_push() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no pushes'; END $$;
		CREATE TRIGGER refuse_push BEFORE INSERT ON outbox_messages FOR EACH ROW WHEN (NEW.type = 'PUSH') EXECUTE FUNCTION refuse_push()`); err != nil {
		t.Fatal(err)
	}
	_, err := d.Run(t.Context(), e.cx, cmd{Name: "x"})
	wantError(t, err, usecase.KindInternal, "PUSH")
	if got := e.outboxPushes(t); len(got) != 0 {
		t.Errorf("a failed attempt wrote pushes: %+v", got)
	}
}

type outboxPush struct {
	id, typ, client, payload string
	group                    *string
}

func (e *env) outboxPushes(t *testing.T) []outboxPush {
	t.Helper()
	rows, err := e.db.Pool().Query(t.Context(), "SELECT id, type, client_id, message_group, payload FROM outbox_messages WHERE type = 'PUSH' ORDER BY ctid")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []outboxPush
	for rows.Next() {
		var r outboxPush
		if err := rows.Scan(&r.id, &r.typ, &r.client, &r.group, &r.payload); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

func TestPushIsAnOutboxRowInPlanOrder(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_pp", name: c.Name}
		return usecase.NewPlan(e.created(cx, t1),
			usecase.Push("test:thing:thg_pp", "thing.creating", map[string]any{"z": 1, "a": "x"}),
			usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}),
			usecase.Push("test:board", "refresh", map[string]any{}, usecase.PushUngrouped(), usecase.PushID("pid_1"), usecase.PushClientCode("globex"))), nil
	}})
	if _, err := d.Run(t.Context(), e.cx, cmd{Name: "one"}); err != nil {
		t.Fatal(err)
	}
	got := e.outboxPushes(t)
	if len(got) != 2 {
		t.Fatalf("pushes %+v", got)
	}
	first := got[0]
	if first.group == nil || *first.group != "test:thing:thg_pp" || first.client != "acme" || !fw.CanonicalTSID(first.id) {
		t.Errorf("first row %+v: want group = topic, client acme, a TSID id", first)
	}
	if want := `{"topic":"test:thing:thg_pp","type":"thing.creating","data":{"a":"x","z":1},"clientCode":"acme","pushId":"` + first.id + `"}`; first.payload != want {
		t.Errorf("first payload\n got %s\nwant %s", first.payload, want)
	}
	second := got[1]
	if second.group != nil || second.id != "pid_1" || second.client != "acme" ||
		second.payload != `{"topic":"test:board","type":"refresh","data":{},"clientCode":"globex","pushId":"pid_1"}` {
		t.Errorf("second row %+v", second)
	}
	if n := e.count(t, "SELECT count(*) FROM outbox_messages WHERE type = 'EVENT'"); n != 1 {
		t.Errorf("a push is not an event: %d EVENT rows, want 1", n)
	}
}

func TestPushOfTheRolledBackAttemptIsNeverWritten(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		t1 := thing{id: "thg_pf", name: c.Name}
		return usecase.NewPlan(e.created(cx, t1),
			usecase.Push("test:thing:thg_pf", "thing.created", map[string]any{}), // written first, then rolled back
			usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{insertErr: errors.New("disk full")})), nil
	}})
	_, err := d.Run(t.Context(), e.cx, cmd{Name: "one"})
	wantError(t, err, usecase.KindInternal, "PERSIST")
	if got := e.outboxPushes(t); len(got) != 0 {
		t.Fatalf("a failed attempt wrote pushes: %+v", got)
	}
}

func TestPushInThePlatformContextNamesNoClient(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		return usecase.NewPlan(e.created(cx, thing{id: "thg_pl"}),
			usecase.Push("test:announcements", "news", map[string]any{"n": 1})), nil
	}})
	if _, err := d.Run(t.Context(), fw.ContextFor(fw.PlatformClient), cmd{}); err != nil {
		t.Fatal(err)
	}
	got := e.outboxPushes(t)
	if len(got) != 1 || got[0].client != "_platform" || strings.Contains(got[0].payload, "clientCode") {
		t.Fatalf("pushes %+v, want one with no clientCode", got)
	}
}

func TestPushOptionsAreChecked(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	for name, step := range map[string]usecase.Step{
		"id too long": usecase.Push("test:thing", "thing.created", map[string]any{}, usecase.PushID("0123456789012345678901234567")),
		"id bad char": usecase.Push("test:thing", "thing.created", map[string]any{}, usecase.PushID("a b")),
		"blank code":  usecase.Push("test:thing", "thing.created", map[string]any{}, usecase.PushClientCode("  ")),
		"long group":  usecase.Push("test:thing", "thing.created", map[string]any{}, usecase.PushMessageGroup(strings.Repeat("g", 256))),
	} {
		d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, c cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			t1 := thing{id: "thg_" + c.Name, name: c.Name}
			return usecase.NewPlan(e.created(cx, t1), usecase.Insert(usecase.NewFresh(cx, t1), thingRepo{}), step), nil
		}})
		_, err := d.Run(t.Context(), e.cx, cmd{Name: "x"})
		if ue, ok := usecase.AsError(err); !ok || ue.Code() != "INVALID_PUSH" {
			t.Errorf("%s: %v, want INVALID_PUSH", name, err)
		}
	}
}
