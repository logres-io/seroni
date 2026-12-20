package usecase_test

import (
	"context"
	"strings"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// usecase.ItemStep (write-path contract section 7, amendment 2026-12-04): a row of outbox_messages
// of a type a framework module owns, written in plan order, neither an aggregate nor an append.

func TestAnOutboxItemIsWrittenInPlanOrderForTheContextsClient(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	written := 0
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		// no aggregate step: an item is not an append, so the plan is not refused as appends only
		return usecase.NewPlan(e.created(cx, thing{id: "thg_item"}),
			usecase.ItemStep(usecase.OutboxItem{Type: usecase.OutboxUsage, ID: "0ABCDEFGHJKMT", Payload: `{"id":"0ABCDEFGHJKMT"}`}, func() { written++ })), nil
	}})
	if _, err := d.Run(t.Context(), e.cx, cmd{}); err != nil {
		t.Fatal(err)
	}
	var typ, client, payload string
	var group *string
	if err := e.db.Pool().QueryRow(t.Context(), "SELECT type, message_group, client_id, payload FROM outbox_messages WHERE id = '0ABCDEFGHJKMT'").
		Scan(&typ, &group, &client, &payload); err != nil {
		t.Fatal(err)
	}
	if typ != "USAGE" || group != nil || client != "acme" || payload != `{"id":"0ABCDEFGHJKMT"}` || written != 1 {
		t.Fatalf("row %s %v %s %s, written %d", typ, group, client, payload, written)
	}
	if n := e.count(t, "SELECT count(*) FROM outbox_messages WHERE type = 'AUDIT_LOG' AND payload LIKE '%\"entityId\":\"thg_item\"%'"); n != 1 {
		t.Errorf("the audit row names the event's subject: %d rows", n)
	}
}

func TestAMalformedOutboxItemFailsTheRun(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	for name, item := range map[string]usecase.OutboxItem{
		"unknown type": {Type: "NOTICE", ID: "a", Payload: "{}"},
		"no id":        {Type: usecase.OutboxUsage, Payload: "{}"},
		"long id":      {Type: usecase.OutboxUsage, ID: strings.Repeat("a", 27), Payload: "{}"},
		"no payload":   {Type: usecase.OutboxUsage, ID: "a"},
	} {
		t.Run(name, func(t *testing.T) {
			d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
				return usecase.NewPlan(e.created(cx, thing{id: "thg_bad"}), usecase.ItemStep(item, nil)), nil
			}})
			_, err := d.Run(t.Context(), e.cx, cmd{})
			wantError(t, err, usecase.KindInternal, "INVALID_OUTBOX_ITEM")
		})
	}
	if n := e.count(t, "SELECT count(*) FROM outbox_messages"); n != 0 {
		t.Errorf("%d rows written", n)
	}
}

func TestTwoOutboxItemsWithOneIDAreAUniqueViolation(t *testing.T) {
	t.Parallel()
	e := newEnv(t)
	d := e.define(t, testCase{execute: func(_ context.Context, cx fw.Context, _ cmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
		item := usecase.OutboxItem{Type: usecase.OutboxUsage, ID: "dup", Payload: "{}"}
		return usecase.NewPlan(e.created(cx, thing{id: "thg_dup"}), usecase.ItemStep(item, nil), usecase.ItemStep(item, nil)), nil
	}})
	_, err := d.Run(t.Context(), e.cx, cmd{})
	wantError(t, err, usecase.KindConflict, "UNIQUE_VIOLATION") // the second row has the first's id
	if n := e.count(t, "SELECT count(*) FROM outbox_messages"); n != 0 {
		t.Errorf("%d rows written", n)
	}
}
