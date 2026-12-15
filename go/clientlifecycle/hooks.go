package clientlifecycle

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"regexp"
	"slices"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/trace"
	"seroni.logres.io/go/usecase"
)

// hookPoint is where in the lifecycle a hook runs (contract section 6).
type hookPoint int

const (
	pointOnboard hookPoint = iota + 1
	pointSuspend
	pointResume
	pointExport
	pointBeforeErase
	pointPurge
)

func (p hookPoint) String() string {
	switch p {
	case pointOnboard:
		return "on-onboard"
	case pointSuspend:
		return "on-suspend"
	case pointResume:
		return "on-resume"
	case pointExport:
		return "on-export"
	case pointBeforeErase:
		return "before-erase"
	case pointPurge:
		return "on-purge"
	}
	return "unknown"
}

var hookName = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)

type outcomeKind int

const (
	outcomeContinue outcomeKind = iota + 1
	outcomeDone
	outcomeFail
)

// Step is what a hook's step is given (contract section 6): the client's row, the open
// transaction of the step, the checkpoint the step before left (the zero value for the first step),
// and the run and step number to key anything outside the transaction on.
//
// What the step writes through Tx commits with the checkpoint or not at all. A hook must be safe to
// repeat: a step can run twice, and a failed transition is started again from its first hook. A
// hook that finds its work done answers Done and writes nothing. The step never commits or rolls
// back Tx.
type Step[C any] struct {
	// Client is the client's row, read in the step's transaction. Delete and read by the
	// Context's client, never by anything taken from the checkpoint.
	Client Client
	// Tx is the step's transaction.
	Tx *database.Tx
	// Checkpoint is where the hook's work is: what its step before returned with Continue.
	Checkpoint C
	// First says this is the hook's first step in this run.
	First bool
	// Run is the long run's id and Number the run's step number: key anything outside the
	// transaction (an HTTP call, an object-store write or delete) on them.
	Run    string
	Number int
}

// Outcome is what a hook's step decided, made by [Step.Continue], [Step.Done] or [Step.Fail]. The
// zero Outcome is none, and a step that returns it without an error has failed.
type Outcome[C any] struct {
	kind          outcomeKind
	checkpoint    C
	count         int64
	kept          int64
	basis         string
	until         time.Time
	remaining     int64
	code, message string
}

// Continue says there is more to do: next is the checkpoint the hook's next step starts from.
func (s *Step[C]) Continue(next C) Outcome[C] {
	return Outcome[C]{kind: outcomeContinue, checkpoint: next}
}

// Done says the hook's work is done; count is what it counted (a purge hook: the rows it deleted).
func (s *Step[C]) Done(count int64) Outcome[C] { return Outcome[C]{kind: outcomeDone, count: count} }

// Fail fails the transition for good with a code and a message. The code is recorded on the
// client's row and in the metrics; the message stays on the long run, so keep customer data out of
// it. For a failure that may pass, return an error instead: the step is tried again.
func (s *Step[C]) Fail(code usecase.ErrorCode, message string) Outcome[C] {
	return Outcome[C]{kind: outcomeFail, code: code.String(), message: message}
}

// Kept records, on a purge hook's Done, rows the hook kept because the law says they must be kept:
// how many, a label for the basis (such as "invoices-7y") and until when. The proof records them.
// Any other hook that returns it fails the run.
func (o Outcome[C]) Kept(count int64, basis string, until time.Time) Outcome[C] {
	o.kept, o.basis, o.until = count, basis, until
	return o
}

// Remaining records, on a purge hook's Done, how many of the client's rows the hook counted after
// deleting. A count above what it kept fails the run: the purge is not complete.
func (o Outcome[C]) Remaining(count int64) Outcome[C] {
	o.remaining = count
	return o
}

// StepFunc is a hook of onboarding, suspension, return or the start of the purge: one bounded
// step. cx is the Context of the client concerned, acting as the application's service principal.
type StepFunc[C any] func(ctx context.Context, cx fw.Context, s *Step[C]) (Outcome[C], error)

// PurgeFunc is a hook of the purge: a StepFunc whose Done may say what was kept and what is left.
type PurgeFunc[C any] = StepFunc[C]

// ExportStep is what an export hook's step is given: a [Step] and the writer of the export's files.
type ExportStep[C any] struct {
	Step[C]
	files *exportFiles
}

// ExportFunc is a hook of the export: one bounded step that writes files with [ExportStep.Write].
type ExportFunc[C any] func(ctx context.Context, cx fw.Context, s *ExportStep[C]) (Outcome[C], error)

// hookInput and hookOutput are a step with its checkpoint encoded.
type hookInput struct {
	client     Client
	tx         *database.Tx
	checkpoint jsontext.Value
	run        string
	number     int
	files      *exportFiles
}

type hookOutput struct {
	kind       outcomeKind
	checkpoint jsontext.Value
	count      HookCount
	code       string
	message    string
}

type hook struct {
	name  string
	point hookPoint
	run   func(ctx context.Context, cx fw.Context, in hookInput) (hookOutput, error)
}

// HookCount is what one hook did in a transition, as the run's result and the proof record it.
type HookCount struct {
	Name  string `json:"name"`
	Point string `json:"point"`
	// Count is what the hook counted: for a purge hook, the rows it deleted.
	Count int64 `json:"count"`
	// Kept, Basis and Until: rows kept for a legal basis, until when.
	Kept  int64     `json:"kept,omitzero"`
	Basis string    `json:"basis,omitzero"`
	Until time.Time `json:"until,omitzero"`
	// Remaining is what the hook counted after deleting.
	Remaining int64 `json:"remaining,omitzero"`
}

func decodeStep[C any](in hookInput) (Step[C], error) {
	s := Step[C]{Client: in.client, Tx: in.tx, First: in.checkpoint == nil, Run: in.run, Number: in.number}
	if in.checkpoint != nil {
		if err := json.Unmarshal(in.checkpoint, &s.Checkpoint); err != nil {
			return Step[C]{}, fatal("CHECKPOINT_INVALID", err)
		}
	}
	return s, nil
}

func encodeOutcome[C any](name string, p hookPoint, out Outcome[C]) (hookOutput, error) {
	res := hookOutput{kind: out.kind, code: out.code, message: out.message}
	switch out.kind {
	case outcomeContinue:
		b, err := json.Marshal(out.checkpoint, json.Deterministic(true))
		if err != nil {
			return hookOutput{}, fatal("CHECKPOINT_INVALID", err)
		}
		res.checkpoint = b
	case outcomeDone:
		if out.count < 0 || out.kept < 0 || out.remaining < 0 {
			return hookOutput{}, fatal("OUTCOME_INVALID", errors.New("a count cannot be negative"))
		}
		if out.kept > 0 && (out.basis == "" || out.until.IsZero()) {
			return hookOutput{}, fatal("OUTCOME_INVALID", errors.New("kept rows need a basis and a date"))
		}
		res.count = HookCount{Name: name, Point: p.String(), Count: out.count, Kept: out.kept, Basis: out.basis, Until: out.until, Remaining: out.remaining}
	case outcomeFail:
		if out.code == "" {
			return hookOutput{}, errors.New("the hook failed the transition without a code (use usecase.MustErrorCode)")
		}
	default:
		return hookOutput{}, errors.New("the hook returned no outcome and no error")
	}
	return res, nil
}

// fatalError fails a run at once with a code of the module's: a value that cannot be used.
type fatalError struct {
	code  string
	cause error
}

func (e *fatalError) Error() string { return e.code + ": " + e.cause.Error() }
func (e *fatalError) Unwrap() error { return e.cause }

func fatal(code string, cause error) error { return &fatalError{code: code, cause: cause} }

func register(r *Registry, p hookPoint, name string, h *hook) error {
	problem := func(msg string) error {
		return &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Key: p.String() + " " + name, Message: msg}}}
	}
	if !hookName.MatchString(name) {
		return problem("a hook's name must match [a-z][a-z0-9-]{0,62}")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.sealed {
		return problem("hooks are registered in the build function, before the application starts")
	}
	for _, other := range r.hooks[p] {
		if other.name == name {
			return problem("two hooks with one name at one hook point")
		}
	}
	if p == pointExport && r.exportStore == "" {
		return problem("an export hook needs the store the export is written to (clientlifecycle.ExportStore)")
	}
	h.name, h.point = name, p
	r.hooks[p] = append(r.hooks[p], h)
	return nil
}

func stepHook[C any](step StepFunc[C]) *hook {
	return &hook{run: func(ctx context.Context, cx fw.Context, in hookInput) (hookOutput, error) {
		s, err := decodeStep[C](in)
		if err != nil {
			return hookOutput{}, err
		}
		out, err := step(ctx, cx, &s)
		if err != nil {
			return hookOutput{}, err
		}
		return encodeOutcome("", 0, out)
	}}
}

// named fills in what encodeOutcome needs to know about the hook.
func (h *hook) call(ctx context.Context, cx fw.Context, in hookInput) (hookOutput, error) {
	ctx, span := trace.Start(ctx, "clientlifecycle hook",
		trace.String("fw.client_lifecycle.hook", h.name),
		trace.String("fw.client_lifecycle.point", h.point.String()))
	defer span.End()
	out, err := h.run(ctx, cx, in)
	if err != nil {
		span.Fail(err)
		return out, err
	}
	if out.kind == outcomeDone {
		if (out.count.Kept != 0 || out.count.Remaining != 0 || out.count.Basis != "") && h.point != pointPurge {
			err := fatal("OUTCOME_INVALID", errors.New("only a purge hook may say what it kept or what is left"))
			span.Fail(err)
			return hookOutput{}, err
		}
		out.count.Name, out.count.Point = h.name, h.point.String()
	}
	return out, nil
}

func nilStep(name string) error {
	return &fw.StartupError{Problems: []fw.Problem{{Module: ModuleID, Key: name, Message: "the hook was given no step function"}}}
}

// OnOnboard registers a hook that runs while a client is ONBOARDING (contract section 7): the
// client is not ACTIVE until every onboarding hook has finished. Hooks run in registration order.
// Register hooks in the build function, after Build.
func OnOnboard[C any](r *Registry, name string, step StepFunc[C]) error {
	if step == nil {
		return nilStep(name)
	}
	return register(r, pointOnboard, name, stepHook(step))
}

// OnSuspend registers a hook that runs after a client is written SUSPENDED; the gate does not wait
// for it.
func OnSuspend[C any](r *Registry, name string, step StepFunc[C]) error {
	if step == nil {
		return nilStep(name)
	}
	return register(r, pointSuspend, name, stepHook(step))
}

// OnResume registers a hook that runs after a client returns to ACTIVE; the gate does not wait for
// it.
func OnResume[C any](r *Registry, name string, step StepFunc[C]) error {
	if step == nil {
		return nilStep(name)
	}
	return register(r, pointResume, name, stepHook(step))
}

// BeforeErase registers a hook that runs at the start of the purge, while the client's key still
// opens its data: work that needs the client's data one last time (telling a third party to forget
// a person). Hooks run in registration order.
func BeforeErase[C any](r *Registry, name string, step StepFunc[C]) error {
	if step == nil {
		return nilStep(name)
	}
	return register(r, pointBeforeErase, name, stepHook(step))
}

// OnPurge registers a hook that deletes the client's rows in the purge, after the key is
// destroyed, in bounded batches by the Context's client. Purge hooks run in REVERSE registration
// order, so that a module registered later, which may hold rows that point at an earlier module's,
// deletes first. Done's count is recorded in the proof, with what the hook kept ([Outcome.Kept])
// and what is left ([Outcome.Remaining]).
func OnPurge[C any](r *Registry, name string, step PurgeFunc[C]) error {
	if step == nil {
		return nilStep(name)
	}
	return register(r, pointPurge, name, stepHook(step))
}

// OnExport registers a hook of the export (contract section 9.2): each step writes files with
// [ExportStep.Write] under clients/{client}/exports/{run}/{hook}/ in the store of [ExportStore].
// What a hook exports, and in which format, is the application's; a protected field is in plaintext
// only if the hook reveals it.
func OnExport[C any](r *Registry, name string, step ExportFunc[C]) error {
	if step == nil {
		return nilStep(name)
	}
	h := &hook{run: func(ctx context.Context, cx fw.Context, in hookInput) (hookOutput, error) {
		s, err := decodeStep[C](in)
		if err != nil {
			return hookOutput{}, err
		}
		es := &ExportStep[C]{Step: s, files: in.files}
		out, err := step(ctx, cx, es)
		if err != nil {
			return hookOutput{}, err
		}
		return encodeOutcome("", 0, out)
	}}
	return register(r, pointExport, name, h)
}

// hooksAt returns the hooks of a point, in the order they run.
func (r *Registry) hooksAt(p hookPoint) []*hook {
	r.mu.RLock()
	defer r.mu.RUnlock()
	hs := append([]*hook(nil), r.hooks[p]...)
	if p == pointPurge {
		slices.Reverse(hs)
	}
	return hs
}

func (r *Registry) hasHooks(p hookPoint) bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.hooks[p]) > 0
}

// seal stops further registrations: the application has started.
func (r *Registry) seal() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.sealed = true
}
