package usecase

import (
	"context"
	"errors"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
)

// Step is one write of a plan: an aggregate's [Insert], [Update] or [Delete], or an [Append] of
// an append-only row. Only this package makes steps.
//
//sumtype:decl
type Step interface {
	step()
	// aggregate returns the client and audit entity of an aggregate step; false for an append.
	aggregate() (fw.ClientID, Entity, bool)
	// apply writes the step; false when the aggregate was stale.
	apply(ctx context.Context, tx *database.Tx) (bool, error)
}

type insertStep[A Aggregate] struct {
	fresh Fresh[A]
	repo  Inserter[A]
}

type updateStep[A Aggregate] struct {
	loaded Loaded[A]
	repo   Updater[A]
}

type deleteStep[A Aggregate] struct {
	loaded Loaded[A]
	repo   Deleter[A]
}

// Insert stores a new aggregate at version 1, for the Context's client.
func Insert[A Aggregate](f Fresh[A], r Inserter[A]) Step {
	return insertStep[A]{fresh: f, repo: r}
}

// Update writes a loaded aggregate: version Loaded.Version() + 1, matching the loaded version.
func Update[A Aggregate](l Loaded[A], r Updater[A]) Step {
	return updateStep[A]{loaded: l, repo: r}
}

// Delete deletes a loaded aggregate, matching the loaded version.
func Delete[A Aggregate](l Loaded[A], r Deleter[A]) Step {
	return deleteStep[A]{loaded: l, repo: r}
}

func (insertStep[A]) step()            {}
func (s insertStep[A]) entity() Entity { return s.fresh.value.AuditEntity() }
func (s insertStep[A]) aggregate() (fw.ClientID, Entity, bool) {
	return s.fresh.client, s.entity(), true
}

func (s insertStep[A]) apply(ctx context.Context, tx *database.Tx) (bool, error) {
	if s.repo == nil {
		return false, fmt.Errorf("usecase.Insert of %T without an Inserter", s.fresh.value)
	}
	return true, s.repo.Insert(ctx, tx, s.fresh.client, s.fresh.value)
}

func (updateStep[A]) step()            {}
func (s updateStep[A]) entity() Entity { return s.loaded.value.AuditEntity() }
func (s updateStep[A]) aggregate() (fw.ClientID, Entity, bool) {
	return s.loaded.client, s.entity(), true
}

func (s updateStep[A]) apply(ctx context.Context, tx *database.Tx) (bool, error) {
	if s.repo == nil {
		return false, fmt.Errorf("usecase.Update of %T without an Updater", s.loaded.value)
	}
	n, err := s.repo.Update(ctx, tx, s.loaded.client, s.loaded.value,
		VersionCheck{Expected: s.loaded.version, Next: s.loaded.version + 1})
	return exactlyOne(n, err, "update", s.entity())
}

func (deleteStep[A]) step()            {}
func (s deleteStep[A]) entity() Entity { return s.loaded.value.AuditEntity() }
func (s deleteStep[A]) aggregate() (fw.ClientID, Entity, bool) {
	return s.loaded.client, s.entity(), true
}

func (s deleteStep[A]) apply(ctx context.Context, tx *database.Tx) (bool, error) {
	if s.repo == nil {
		return false, fmt.Errorf("usecase.Delete of %T without a Deleter", s.loaded.value)
	}
	n, err := s.repo.Delete(ctx, tx, s.loaded.client, s.loaded.value,
		VersionCheck{Expected: s.loaded.version, Next: s.loaded.version + 1})
	return exactlyOne(n, err, "delete", s.entity())
}

// Appender writes one kind of append-only row (an activity entry, a log line, a projection) in a
// plan's transaction: an INSERT the application owns. The row carries everything it stores,
// including its client (take it from the Context when the plan is built).
type Appender[R any] interface {
	Append(ctx context.Context, tx *database.Tx, row R) error
}

type appendStep[R any] struct {
	row      R
	appender Appender[R]
}

// Append writes an append-only row in the plan's transaction, in plan order beside the aggregate
// steps: committed or rolled back with them, written again by a retried attempt only, never
// version-checked and never the audit row's subject (that is the plan's first aggregate step,
// wherever the appends are). A plan of appends only, with no aggregate step, is refused (INTERNAL
// APPEND_ONLY_PLAN): the appends belong to an aggregate change, which the audit row names. Use an
// aggregate step for anything that is loaded, changed or deleted later; use Append for rows that
// are only ever inserted.
func Append[R any](row R, a Appender[R]) Step { return appendStep[R]{row: row, appender: a} }

func (appendStep[R]) step()                                  {}
func (appendStep[R]) aggregate() (fw.ClientID, Entity, bool) { return fw.ClientID{}, Entity{}, false }

func (s appendStep[R]) apply(ctx context.Context, tx *database.Tx) (bool, error) {
	if s.appender == nil {
		return false, fmt.Errorf("usecase.Append of %T without an Appender", s.row)
	}
	return true, s.appender.Append(ctx, tx, s.row)
}

func exactlyOne(n int64, err error, op string, e Entity) (bool, error) {
	switch {
	case err != nil:
		return false, err
	case n == 0:
		return false, nil
	case n > 1:
		return false, fmt.Errorf("%s of %s %s affected %d rows", op, e.Type, e.ID, n)
	}
	return true, nil
}

// AnyPlan is any [*Plan] regardless of its result event type, so [Plan.Merge] can combine plans
// from multiple use cases into one atomic transaction. Only this package implements it.
type AnyPlan interface {
	planParts() planParts
}

type planParts struct {
	events   []event.Event
	steps    []Step
	jobs     []DispatchJob
	noChange bool
	mergeErr error
}

// Plan is what a use case decided to write: the steps in order, the events (the first is the
// use case's result) and dispatch jobs. A plan from [NewPlan] carries at least one event; a plan
// from [NoChange] or [NoChangeBecause] records an idempotent no-op with nothing written.
type Plan[E event.Event] struct {
	first    E
	events   []event.Event
	steps    []Step
	jobs     []DispatchJob
	noChange bool
	reason   string
	mergeErr error
}

func (p *Plan[E]) planParts() planParts {
	if p == nil {
		return planParts{noChange: true}
	}
	return planParts{
		events:   p.events,
		steps:    p.steps,
		jobs:     p.jobs,
		noChange: p.noChange,
		mergeErr: p.mergeErr,
	}
}

// Event returns the plan's result event and true, or the zero value and false for a nil or
// [NoChange] plan. Use it when a composite command inspects one use case's planned event before
// planning the next.
func (p *Plan[E]) Event() (E, bool) {
	if p == nil || p.noChange {
		var zero E
		return zero, false
	}
	return p.first, true
}

// IsNoChange reports whether the plan is an idempotent [NoChange] outcome.
func (p *Plan[E]) IsNoChange() bool {
	return p != nil && p.noChange
}

// Merge returns a new plan combining p with others in order: all aggregate writes, appends, pushes,
// module steps, events and dispatch jobs from others follow p's own, and all commit in one
// transaction with p's first event as the result. Neither p nor any other plan is modified.
//
// A nil or [NoChange] entry in others is a no-op. Merging a non-empty plan into a [NoChange] plan
// (which has no result event) records an error that the runner refuses as
// INTERNAL / MERGE_INTO_NO_CHANGE.
func (p *Plan[E]) Merge(others ...AnyPlan) *Plan[E] {
	if p == nil {
		return nil
	}
	out := &Plan[E]{
		first:    p.first,
		events:   append([]event.Event(nil), p.events...),
		steps:    append([]Step(nil), p.steps...),
		jobs:     append([]DispatchJob(nil), p.jobs...),
		noChange: p.noChange,
		reason:   p.reason,
		mergeErr: p.mergeErr,
	}
	for _, o := range others {
		if o == nil {
			continue
		}
		parts := o.planParts()
		if parts.mergeErr != nil && out.mergeErr == nil {
			out.mergeErr = parts.mergeErr
		}
		if parts.noChange {
			continue
		}
		if out.noChange {
			if out.mergeErr == nil {
				out.mergeErr = errors.New("cannot merge a plan with writes or events into a NoChange plan")
			}
			continue
		}
		out.events = append(out.events, parts.events...)
		out.steps = append(out.steps, parts.steps...)
		out.jobs = append(out.jobs, parts.jobs...)
	}
	return out
}

// NewPlan returns a plan whose result is first, with the writes in order. A step from [Steps]
// stands for its steps, in its place.
func NewPlan[E event.Event](first E, steps ...Step) *Plan[E] {
	return &Plan[E]{first: first, events: []event.Event{first}, steps: flatten(nil, steps)}
}

// stepGroup is several steps given as one, from [Steps].
type stepGroup struct{ steps []Step }

// Steps returns one step that stands for steps, in order: [NewPlan] puts them in its place. It is
// for a framework module whose one thing needs more than one step, such as the mail module's
// Mails.Mail (a row and its report after the commit), so the caller adds one value. A nil step in
// it is refused like any nil step of the plan.
func Steps(steps ...Step) Step { return stepGroup{steps: append([]Step(nil), steps...)} }

func (stepGroup) step()                                  {}
func (stepGroup) aggregate() (fw.ClientID, Entity, bool) { return fw.ClientID{}, Entity{}, false }

// apply is never called: NewPlan replaces a group by its steps.
func (stepGroup) apply(context.Context, *database.Tx) (bool, error) {
	return false, errors.New("usecase: a group of steps is replaced by its steps in NewPlan")
}

func flatten(into, steps []Step) []Step {
	for _, s := range steps {
		if g, ok := s.(stepGroup); ok {
			into = flatten(into, g.steps)
			continue
		}
		into = append(into, s)
	}
	return into
}

// NoChange returns a plan for an idempotent no-op: Validate and Authorize succeeded, Execute
// decided nothing needs to change, so the runner begins no transaction, writes no aggregate,
// event, or audit row, and records fw_usecase_runs_total{outcome="no_change"}.
func NoChange[E event.Event]() *Plan[E] {
	return &Plan[E]{noChange: true}
}

// NoChangeBecause is [NoChange] with a caller-visible reason (returned by
// [Committed.NoChangeReason]).
func NoChangeBecause[E event.Event](reason string) *Plan[E] {
	return &Plan[E]{noChange: true, reason: reason}
}

// Emit adds another event, written to the outbox after the earlier ones.
func (p *Plan[E]) Emit(ev event.Event) *Plan[E] {
	p.events = append(p.events, ev)
	return p
}

// Dispatch adds a dispatch job, written to the outbox in the same transaction, after the events
// and before the audit row (write-path contract section 7a).
func (p *Plan[E]) Dispatch(job DispatchJob) *Plan[E] {
	p.jobs = append(p.jobs, job)
	return p
}

// Push adds one or more validated push messages (built with [NewPush]) to the plan, written in
// plan order in the same transaction.
func (p *Plan[E]) Push(msgs ...PushMsg) *Plan[E] {
	for _, m := range msgs {
		p.steps = append(p.steps, m.step)
	}
	return p
}
