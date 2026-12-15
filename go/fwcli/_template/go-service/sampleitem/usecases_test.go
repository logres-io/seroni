package sampleitem_test

import (
	"encoding/json"
	"strings"
	"testing"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"

	"example.com/sample/service/sampleitem"
)

// The three use cases against PostgreSQL, without HTTP: what each commits, the event and the timer
// it writes to the outbox, what it refuses, and that another client sees nothing.

// editor may read, open and close.
func editor(client fw.ClientID) fw.Context {
	return fw.ContextFor(client).WithPrincipal(fw.MustPrincipalID("prn_editor")).WithPermissions(sampleitem.Read, sampleitem.Manage)
}

// service is what a receiver runs as: the application's service principal, no permissions.
func service(client fw.ClientID) fw.Context {
	return fw.ContextFor(client).WithPrincipalOfKind(fw.MustPrincipalID("prn_svc"), fw.PrincipalService)
}

func (r *rig) open(client fw.ClientID, title string) string {
	r.t.Helper()
	done, err := r.built.UseCases.Open.Run(r.ctx, editor(client), sampleitem.OpenCmd{Title: title})
	if err != nil {
		r.t.Fatalf("open: %v", err)
	}
	ev, _ := done.Event()
	return ev.ID
}

// item is version:status:flagged of one sample item.
func (r *rig) item(itemID string) string {
	r.t.Helper()
	return r.query(`SELECT version || ':' || status || ':' || flagged FROM sample_items WHERE id = $1`, itemID)
}

func failed(t *testing.T, err error, code string) {
	t.Helper()
	ue, ok := usecase.AsError(err)
	if !ok {
		t.Fatalf("expected a use case error %s, got %v", code, err)
	}
	if ue.Code() != code {
		t.Fatalf("code %s, want %s", ue.Code(), code)
	}
}

func TestOpenStoresTheItemWritesTheEventAndSetsTheReviewTimer(t *testing.T) {
	r := startService(t, nil)
	itemID := r.open(acme, "  First  ")

	if got := r.query(`SELECT client_id || ':' || title || ':' || status || ':' || version FROM sample_items WHERE id = $1`, itemID); got != "acme:First:OPEN:1" {
		t.Errorf("row %s", got)
	}
	if !strings.HasPrefix(itemID, "sampleitem_") {
		t.Errorf("id %s does not carry the aggregate's prefix", itemID)
	}
	ev := r.query(`SELECT payload FROM outbox_messages WHERE type = 'EVENT'`)
	var event map[string]any
	if err := json.Unmarshal([]byte(ev), &event); err != nil {
		t.Fatal(err)
	}
	if event["type"] != sampleitem.OpenedType.String() || event["subject"] == nil {
		t.Errorf("event %s", ev)
	}

	var job map[string]any
	if err := json.Unmarshal([]byte(r.query(`SELECT payload FROM outbox_messages WHERE type = 'DISPATCH_JOB'`)), &job); err != nil {
		t.Fatal(err)
	}
	due := start.Add(sampleitem.ReviewAfter).Format("2006-01-02T15:04:05Z")
	if job["code"] != sampleitem.ReviewJob || job["scheduledFor"] != due || job["idempotencyKey"] != "review:"+itemID {
		t.Errorf("timer %v, want %s due %s keyed on the item", job, sampleitem.ReviewJob, due)
	}
	if target, _ := job["targetUrl"].(string); !strings.HasSuffix(target, "/fc/dispatch/"+sampleitem.ReviewEndpoint) {
		t.Errorf("timer target %v, want the review endpoint", job["targetUrl"])
	}
}

func TestARejectedOpenWritesNothing(t *testing.T) {
	r := startService(t, nil)
	_, err := r.built.UseCases.Open.Run(r.ctx, editor(acme), sampleitem.OpenCmd{Title: "   "})
	failed(t, err, sampleitem.TitleRequired.String())
	_, err = r.built.UseCases.Open.Run(r.ctx, editor(acme), sampleitem.OpenCmd{Title: strings.Repeat("x", sampleitem.TitleMax+1)})
	failed(t, err, sampleitem.TitleTooLong.String())
	_, err = r.built.UseCases.Open.Run(r.ctx, fw.ContextFor(acme).WithPrincipal(fw.MustPrincipalID("prn_reader")).WithPermissions(sampleitem.Read), sampleitem.OpenCmd{Title: "No"})
	failed(t, err, usecase.PermissionRequired.String())
	if n := r.count(`SELECT count(*) FROM sample_items`) + r.count(`SELECT count(*) FROM outbox_messages`); n != 0 {
		t.Errorf("%d rows written by refused commands", n)
	}
}

func TestClosingTwiceIsNoChange(t *testing.T) {
	r := startService(t, nil)
	itemID := r.open(acme, "Close me")
	done, err := r.built.UseCases.Close.Run(r.ctx, editor(acme), sampleitem.CloseCmd{ID: itemID})
	if err != nil || !done.Changed() {
		t.Fatalf("first close: %v changed=%v", err, done.Changed())
	}
	again, err := r.built.UseCases.Close.Run(r.ctx, editor(acme), sampleitem.CloseCmd{ID: itemID})
	if err != nil || again.Changed() {
		t.Fatalf("second close: %v changed=%v, want no change", err, again.Changed())
	}
	if got := r.item(itemID); got != "2:CLOSED:false" {
		t.Errorf("item %s", got)
	}
	if n := r.count(`SELECT count(*) FROM outbox_messages WHERE type = 'EVENT' AND payload::jsonb ->> 'type' = $1`, sampleitem.ClosedType.String()); n != 1 {
		t.Errorf("%d closed events, want 1", n)
	}
}

func TestFlagRunsOnlyAsTheServiceAndDecidesFromTheState(t *testing.T) {
	r := startService(t, nil)
	itemID := r.open(acme, "Review me")
	_, err := r.built.UseCases.Flag.Run(r.ctx, editor(acme), sampleitem.FlagCmd{ID: itemID})
	failed(t, err, usecase.ServiceRequired.String())

	done, err := r.built.UseCases.Flag.Run(r.ctx, service(acme), sampleitem.FlagCmd{ID: itemID})
	if err != nil || !done.Changed() {
		t.Fatalf("flag: %v", err)
	}
	again, err := r.built.UseCases.Flag.Run(r.ctx, service(acme), sampleitem.FlagCmd{ID: itemID})
	if err != nil || again.Changed() {
		t.Fatalf("second flag: %v changed=%v, want no change", err, again.Changed())
	}
	closed := r.open(acme, "Closed first")
	if _, err := r.built.UseCases.Close.Run(r.ctx, editor(acme), sampleitem.CloseCmd{ID: closed}); err != nil {
		t.Fatal(err)
	}
	if late, err := r.built.UseCases.Flag.Run(r.ctx, service(acme), sampleitem.FlagCmd{ID: closed}); err != nil || late.Changed() {
		t.Fatalf("flag of a closed item: %v changed=%v, want no change", err, late.Changed())
	}
	if got := r.item(itemID) + " " + r.item(closed); got != "2:OPEN:true 2:CLOSED:false" {
		t.Errorf("items %s", got)
	}
}

func TestAnotherClientCanNeitherSeeNorChangeTheItem(t *testing.T) {
	r := startService(t, nil)
	itemID := r.open(acme, "Acme's")
	_, err := r.built.UseCases.Close.Run(r.ctx, editor(other), sampleitem.CloseCmd{ID: itemID})
	failed(t, err, sampleitem.NotFound.String())
	items, _, err := sampleitem.List(r.ctx, r.built.DB, other, "", "", 10)
	if err != nil || len(items) != 0 {
		t.Fatalf("other client's list %v %v", items, err)
	}
	if got := r.item(itemID); got != "1:OPEN:false" {
		t.Errorf("item %s", got)
	}
}
