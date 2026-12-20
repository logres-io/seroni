package usecase_test

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/usecase/usecasetest"
)

type secondEvent struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
	Tag  string         `json:"tag"`
}

func (e secondEvent) Metadata() event.Metadata { return e.Meta }

var secondCreated = event.MustType("test:things:second:created")

type itemCmd struct {
	usecase.NoAuditData
	ID   string
	Name string
}

type createFirstUC struct {
	usecase.NoValidation[itemCmd]
	execute func(ctx context.Context, cx fw.Context, c itemCmd, db database.Conn) (*usecase.Plan[thingEvent], error)
}

func (createFirstUC) Authorize(_ context.Context, _ fw.Context, _ itemCmd) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u createFirstUC) Execute(ctx context.Context, cx fw.Context, a usecase.Authorized[itemCmd], db database.Conn) (*usecase.Plan[thingEvent], error) {
	return u.execute(ctx, cx, a.Command(), db)
}

type createSecondUC struct {
	events *event.Factory
	repo   thingRepo
	perm   fw.Permission
}

func (createSecondUC) Validate(_ context.Context, _ fw.Context, c itemCmd) error {
	if c.Name == "" {
		return usecase.Validation(usecase.MustErrorCode("NAME_REQUIRED"), "Name is required.")
	}
	return nil
}

func (u createSecondUC) Authorize(_ context.Context, cx fw.Context, _ itemCmd) (usecase.Grant, error) {
	if u.perm.String() != "" {
		return usecase.Require(cx, u.perm)
	}
	return usecase.Public(), nil
}

func (u createSecondUC) Execute(_ context.Context, cx fw.Context, a usecase.Authorized[itemCmd], _ database.Conn) (*usecase.Plan[secondEvent], error) {
	c := a.Command()
	if c.Name == "skip" {
		return usecase.NoChangeBecause[secondEvent]("nothing to do"), nil
	}
	t := thing{id: c.ID, name: c.Name}
	ev := secondEvent{
		Meta: u.events.Metadata(cx, secondCreated, c.ID),
		ID:   c.ID,
		Tag:  "from-second",
	}
	return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, t), u.repo)), nil
}

type compositeCmd struct {
	usecase.NoAuditData
	firstID    string
	firstName  string
	secondID   string
	secondName string
}

type compositeUC struct {
	usecase.NoValidation[compositeCmd]
	first  createFirstUC
	second createSecondUC
}

func (compositeUC) Authorize(_ context.Context, _ fw.Context, _ compositeCmd) (usecase.Grant, error) {
	return usecase.Public(), nil
}

func (u compositeUC) Execute(ctx context.Context, cx fw.Context, a usecase.Authorized[compositeCmd], db database.Conn) (*usecase.Plan[thingEvent], error) {
	c := a.Command()
	// Plan use case 1 (no transaction open yet)
	p1, err := usecase.PlanOf(ctx, cx, a, db, u.first, itemCmd{ID: c.firstID, Name: c.firstName})
	if err != nil {
		return nil, err
	}
	// Inspect planned event from step 1 for mapping/enrichment into step 2
	ev1, hasEv1 := p1.Event()
	secondName := c.secondName
	if hasEv1 && secondName == "from-first" {
		secondName = ev1.Name + "-child"
	}
	// Plan use case 2 (still no transaction)
	p2, err := usecase.PlanOf(ctx, cx, a, db, u.second, itemCmd{ID: c.secondID, Name: secondName})
	if err != nil {
		return nil, err
	}
	return p1.Merge(p2), nil
}

func TestPlanMergeCommitsAtomicallyWithOneAuditRow(t *testing.T) {
	e := newEnv(t)
	repo := thingRepo{}
	first := createFirstUC{
		execute: func(_ context.Context, cx fw.Context, c itemCmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			ev := thingEvent{Meta: e.events.Metadata(cx, thingCreated, c.ID), ID: c.ID, Name: c.Name}
			return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, thing{id: c.ID, name: c.Name}), repo)), nil
		},
	}
	// second requires a standalone permission that e.cx does NOT hold — proves least-privilege
	// composite commands can authorize at the outer command boundary.
	second := createSecondUC{events: e.events, repo: repo, perm: fw.MustPermission("test:second:write")}

	comp := compositeUC{
		first:  first,
		second: second,
	}

	got, err := usecase.Run(t.Context(), e.runner, e.cx, usecase.MustName("create-pair"), comp, compositeCmd{
		firstID:    "t1",
		firstName:  "alpha",
		secondID:   "t2",
		secondName: "from-first",
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	ev, ok := got.Event()
	if !ok || ev.ID != "t1" {
		t.Fatalf("primary event = (%+v, %v), want t1", ev, ok)
	}

	// Both aggregates persisted in the single transaction
	for _, want := range []struct{ id, name string }{{"t1", "alpha"}, {"t2", "alpha-child"}} {
		loaded, found, err := repo.Find(t.Context(), e.db, e.cx.Client(), want.id)
		if err != nil || !found {
			t.Fatalf("Find(%s) = (%v, %v), want found", want.id, found, err)
		}
		if loaded.Get().name != want.name {
			t.Fatalf("thing %s name = %q, want %q", want.id, loaded.Get().name, want.name)
		}
	}

	// Both events emitted in order, and exactly ONE audit row for the outer command
	_ = usecasetest.AssertEmitted[thingEvent](t, e.db, thingCreated)
	ev2 := usecasetest.AssertEmitted[secondEvent](t, e.db, secondCreated)
	if ev2.Data.ID != "t2" || ev2.Data.Tag != "from-second" {
		t.Fatalf("second event = %+v, want t2/from-second", ev2.Data)
	}
	audits := usecasetest.AuditLogs(t, e.db)
	if len(audits) != 1 || audits[0].Operation != "create-pair" {
		t.Fatalf("audits = %+v, want single audit for create-pair", audits)
	}
}

func TestPlanMergeRollsBackBothOnConflictAndRetriesWholeCommand(t *testing.T) {
	e := newEnv(t, usecase.WithWait(func(context.Context, time.Duration) error { return nil }))
	repo := thingRepo{}
	// Seed t2 so step 2 updates it
	_, err := usecase.Run(t.Context(), e.runner, e.cx, usecase.MustName("create-first"), createFirstUC{
		execute: func(_ context.Context, cx fw.Context, c itemCmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			ev := thingEvent{Meta: e.events.Metadata(cx, thingCreated, c.ID), ID: c.ID, Name: c.Name}
			return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, thing{id: c.ID, name: c.Name}), repo)), nil
		},
	}, itemCmd{ID: "t2", Name: "initial"})
	if err != nil {
		t.Fatalf("seed failed: %v", err)
	}

	var step1Attempts atomic.Int32
	var step2Calls atomic.Int32
	staleZero := int64(0)

	// Step 2 forces a stale conflict on attempt 1, succeeds on attempt 2.
	comp := createFirstUC{
		execute: func(ctx context.Context, cx fw.Context, _ itemCmd, db database.Conn) (*usecase.Plan[thingEvent], error) {
			step1Attempts.Add(1)
			ev1 := thingEvent{Meta: e.events.Metadata(cx, thingCreated, "t1"), ID: "t1", Name: "inserted-once"}
			p1 := usecase.NewPlan(ev1, usecase.Insert(usecase.NewFresh(cx, thing{id: "t1", name: "inserted-once"}), repo))

			loaded, found, err := repo.Find(ctx, db, cx.Client(), "t2")
			if err != nil || !found {
				return nil, usecase.NotFound(usecase.MustErrorCode("NOT_FOUND"), "missing t2")
			}
			updRepo := repo
			if step2Calls.Add(1) == 1 {
				updRepo.updateRows = &staleZero
			}
			ev2 := secondEvent{Meta: e.events.Metadata(cx, secondCreated, "t2"), ID: "t2", Tag: "updated"}
			p2 := usecase.NewPlan(ev2, usecase.Update(loaded.With(thing{id: "t2", name: "updated"}), updRepo))
			return p1.Merge(p2), nil
		},
	}

	retryPolicy := usecase.MustRetry(3, time.Millisecond)
	_, err = usecase.Run(t.Context(), e.runner, e.cx, usecase.MustName("create-first"), comp, itemCmd{ID: "t1", Name: "x"}, usecase.WithConflictPolicy(retryPolicy))
	if err != nil {
		t.Fatalf("expected retry to succeed, got %v", err)
	}
	if step1Attempts.Load() != 2 {
		t.Fatalf("attempts = %d, want 2", step1Attempts.Load())
	}
	// t1 exists (attempt 1 rolled back cleanly, attempt 2 succeeded) and t2 is updated.
	l1, ok1, err := repo.Find(t.Context(), e.db, e.cx.Client(), "t1")
	if err != nil || !ok1 || l1.Get().name != "inserted-once" {
		t.Fatalf("t1 = (%+v, %v, %v)", l1, ok1, err)
	}
	l2, ok2, err := repo.Find(t.Context(), e.db, e.cx.Client(), "t2")
	if err != nil || !ok2 || l2.Get().name != "updated" {
		t.Fatalf("t2 = (%+v, %v, %v)", l2, ok2, err)
	}
}

func TestPlanMergeNoChangeSemantics(t *testing.T) {
	e := newEnv(t)
	repo := thingRepo{}
	first := createFirstUC{
		execute: func(_ context.Context, cx fw.Context, c itemCmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
			if c.Name == "noop" {
				return usecase.NoChange[thingEvent](), nil
			}
			ev := thingEvent{Meta: e.events.Metadata(cx, thingCreated, c.ID), ID: c.ID, Name: c.Name}
			return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, thing{id: c.ID, name: c.Name}), repo)), nil
		},
	}
	second := createSecondUC{events: e.events, repo: repo}
	comp := compositeUC{first: first, second: second}

	// 1. Real plan + NoChange plan -> commits step 1 only
	got, err := usecase.Run(t.Context(), e.runner, e.cx, usecase.MustName("merge-noop"), comp, compositeCmd{
		firstID: "t1", firstName: "only-first", secondID: "t2", secondName: "skip",
	})
	if err != nil {
		t.Fatalf("real + NoChange failed: %v", err)
	}
	if !got.Changed() {
		t.Fatalf("expected changed=true")
	}

	// 2. NoChange + NoChange -> stays NoChange
	got, err = usecase.Run(t.Context(), e.runner, e.cx, usecase.MustName("merge-noop"), comp, compositeCmd{
		firstID: "t3", firstName: "noop", secondID: "t4", secondName: "skip",
	})
	if err != nil {
		t.Fatalf("NoChange + NoChange failed: %v", err)
	}
	if got.Changed() {
		t.Fatalf("expected changed=false")
	}

	// 3. NoChange + Real plan -> refused as INTERNAL / MERGE_INTO_NO_CHANGE
	_, err = usecase.Run(t.Context(), e.runner, e.cx, usecase.MustName("merge-noop"), comp, compositeCmd{
		firstID: "t5", firstName: "noop", secondID: "t6", secondName: "has-write",
	})
	ue, ok := usecase.AsError(err)
	if !ok || ue.Kind() != usecase.KindInternal || ue.Code() != "MERGE_INTO_NO_CHANGE" {
		t.Fatalf("err = %v, want INTERNAL / MERGE_INTO_NO_CHANGE", err)
	}
}

func TestPlanOfEnforcesAuthorizationAndValidation(t *testing.T) {
	e := newEnv(t)
	second := createSecondUC{events: e.events, repo: thingRepo{}, perm: fw.MustPermission("test:second:write")}

	// Zero / nil Authorization fails closed
	_, err := usecase.PlanOf(t.Context(), e.cx, nil, e.db, second, itemCmd{ID: "t1", Name: "ok"})
	ue, ok := usecase.AsError(err)
	if !ok || ue.Kind() != usecase.KindAuthorization {
		t.Fatalf("nil auth err = %v, want AUTHORIZATION", err)
	}

	// A zero Authorized proof (not made by the runner) fails closed too
	_, err = usecase.PlanOf(t.Context(), e.cx, usecase.Authorized[itemCmd]{}, e.db, second, itemCmd{ID: "t1", Name: "ok"})
	ue, ok = usecase.AsError(err)
	if !ok || ue.Kind() != usecase.KindAuthorization || ue.Code() != "NOT_AUTHORIZED" {
		t.Fatalf("zero Authorized err = %v, want AUTHORIZATION / NOT_AUTHORIZED", err)
	}

	// PlanAuthorizedOf runs the sub-use-case's own Authorize check and refuses missing permission
	_, err = usecase.PlanAuthorizedOf(t.Context(), e.cx, e.db, second, itemCmd{ID: "t1", Name: "ok"})
	ue, ok = usecase.AsError(err)
	if !ok || ue.Kind() != usecase.KindAuthorization || ue.Code() != "PERMISSION_REQUIRED" {
		t.Fatalf("PlanAuthorizedOf err = %v, want AUTHORIZATION / PERMISSION_REQUIRED", err)
	}

	// Validation error from sub-use-case propagates through outer command
	comp := compositeUC{
		first: createFirstUC{
			execute: func(_ context.Context, cx fw.Context, c itemCmd, _ database.Conn) (*usecase.Plan[thingEvent], error) {
				ev := thingEvent{Meta: e.events.Metadata(cx, thingCreated, c.ID), ID: c.ID, Name: c.Name}
				return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, thing{id: c.ID, name: c.Name}), thingRepo{})), nil
			},
		},
		second: second,
	}
	_, err = usecase.Run(t.Context(), e.runner, e.cx, usecase.MustName("validate-sub"), comp, compositeCmd{
		firstID: "t1", firstName: "a", secondID: "t2", secondName: "",
	})
	ue, ok = usecase.AsError(err)
	if !ok || ue.Kind() != usecase.KindValidation || ue.Code() != "NAME_REQUIRED" {
		t.Fatalf("sub validation err = %v, want VALIDATION / NAME_REQUIRED", err)
	}
}
