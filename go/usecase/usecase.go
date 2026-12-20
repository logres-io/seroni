package usecase

import (
	"context"
	"errors"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/trace"
)

// UseCase is one business operation (write-path contract section 3): validate the command's
// shape, authorize the caller, then execute, which loads what it needs once and returns a plan.
// The interface has all three methods, so a use case without an authorization step does not
// compile; the name (for logs, metrics and the audit row) is an argument of [Define], not a method.
// A use case with nothing to validate embeds [NoValidation].
type UseCase[C any, E event.Event] interface {
	// Validate checks the command without loading data; nil when there is nothing to check.
	// Return a *Error (usually VALIDATION) to refuse. Embed [NoValidation] when there is nothing
	// to check.
	Validate(ctx context.Context, cx fw.Context, cmd C) error
	// Authorize decides whether the caller may run it: a Grant from Public or Require, or an
	// error (usually an AUTHORIZATION *Error). It runs after Validate, so the command has passed it.
	Authorize(ctx context.Context, cx fw.Context, cmd C) (Grant, error)
	// Execute loads what it needs (once), applies the rules and returns the plan to write, or a
	// *Error. It never begins, commits or writes anything itself. It reads through db, the
	// connection the runner hands it, and through nothing it kept: in a run of its own db is the
	// database instance, and in a run that joined a caller's transaction ([Defined.RunJoined]) it is
	// that transaction, so the read sees what the transaction wrote.
	Execute(ctx context.Context, cx fw.Context, cmd Authorized[C], db database.Conn) (*Plan[E], error)
}

// NoValidation is the explicit "this use case has nothing to validate": embed it and the Validate
// requirement is met by a method that accepts every command. It is a choice made in the use case's
// declaration, visible in review; a use case that defines its own Validate with a drifted
// signature does not compile, because the method declared on the outer type shadows the promoted
// one and the interface is then not satisfied.
type NoValidation[C any] struct{}

// Validate accepts every command.
func (NoValidation[C]) Validate(context.Context, fw.Context, C) error { return nil }

// AuthorizedProof proves that an outer command has already passed its Authorize phase.
// [Authorized] implements it; only the runner creates a valid one.
type AuthorizedProof interface {
	isAuthorized() bool
}

// Authorized is a command that passed Authorize; Execute receives only this, so business logic
// never runs on an unauthorised command through the runner. Only the runner makes a non-zero one.
type Authorized[C any] struct {
	cmd C
	ok  bool
}

func (a Authorized[C]) isAuthorized() bool { return a.ok }

// Command returns the command.
func (a Authorized[C]) Command() C { return a.cmd }

// Grant is Authorize's permission to proceed. The zero Grant is a refusal.
type Grant struct{ ok bool }

// Public declares an operation deliberately open to every caller (Java's Authorize.PUBLIC):
// greppable, and a choice made in code.
func Public() Grant { return Grant{ok: true} }

// PermissionRequired is the code of the error Require returns.
var PermissionRequired = MustErrorCode("PERMISSION_REQUIRED")

// Require grants when the Context holds a permission matching p, and returns an AUTHORIZATION
// error otherwise.
func Require(cx fw.Context, p fw.Permission) (Grant, error) {
	if cx.HasPermission(p) {
		return Grant{ok: true}, nil
	}
	return Grant{}, Authorization(PermissionRequired, "The permission "+p.String()+" is required.")
}

// ServiceRequired is the code of the error RequireService returns.
var ServiceRequired = MustErrorCode("SERVICE_REQUIRED")

// RequireService grants when the Context's principal is a service ([fw.PrincipalService]): the
// receivers' service principal, a scheduled job, or a provider webhook's
// [fw.ServiceContextFor]. Anyone else (a user, a field worker, a principal of unknown kind, no
// principal) gets an AUTHORIZATION error, whatever permissions they hold. Use it for a use case
// only the platform's deliveries or the application's own services run; a service principal
// carries no permissions, so Require cannot express this.
func RequireService(cx fw.Context) (Grant, error) {
	if k, ok := cx.PrincipalKind(); ok && k == fw.PrincipalService {
		return Grant{ok: true}, nil
	}
	return Grant{}, Authorization(ServiceRequired, "Only a service may do this.")
}

// Committed is the result of a run that succeeded: either a committed plan ([Committed.Changed] is
// true and [Committed.Event] returns the plan's first event and true), or a [NoChange] outcome
// ([Committed.Changed] is false, [Committed.Event] returns the zero value and false, and nothing
// was written). Only the runner makes a non-zero one.
type Committed[E any] struct {
	event    E
	ok       bool
	noChange bool
	reason   string
}

// Event returns the committed result event and true, or the zero value and false when
// [Committed.Changed] is false (a [NoChange] outcome or the zero Committed).
func (c Committed[E]) Event() (E, bool) {
	if !c.Changed() {
		var zero E
		return zero, false
	}
	return c.event, true
}

// Changed reports whether the run committed a change (true) or completed as [NoChange] (false).
func (c Committed[E]) Changed() bool { return c.ok && !c.noChange }

// NoChangeReason returns the reason passed to [NoChangeBecause], or "" for [NoChange] or a
// committed change.
func (c Committed[E]) NoChangeReason() string { return c.reason }

// ConflictPolicy is what to do when an attempt finds the data changed underneath it (a stale
// aggregate, a serialization failure, a deadlock).
type ConflictPolicy struct {
	attempts int
	backoff  time.Duration
}

// Fail fails with CONFLICT / STALE_AGGREGATE at the first conflict (the default).
func Fail() ConflictPolicy { return ConflictPolicy{attempts: 1} }

// Retry runs the whole use case again, up to attempts in total (2 to 10), waiting backoff
// between attempts, each wait randomised between half and one and a half times it.
func Retry(attempts int, backoff time.Duration) (ConflictPolicy, error) {
	if attempts < 2 || attempts > 10 {
		return ConflictPolicy{}, fmt.Errorf("retry attempts must be 2 to 10: %d", attempts)
	}
	if backoff < 0 {
		return ConflictPolicy{}, fmt.Errorf("retry backoff must not be negative: %v", backoff)
	}
	return ConflictPolicy{attempts: attempts, backoff: backoff}, nil
}

// MustRetry is [Retry] for literal conflict policies; it panics on invalid arguments.
func MustRetry(attempts int, backoff time.Duration) ConflictPolicy {
	p, err := Retry(attempts, backoff)
	if err != nil {
		panic(err)
	}
	return p
}

// DefineOption configures [Define].
type DefineOption func(*definition)

type definition struct {
	policy ConflictPolicy
}

// WithConflictPolicy sets the use case's conflict policy.
func WithConflictPolicy(p ConflictPolicy) DefineOption {
	return func(d *definition) { d.policy = p }
}

// Defined is a use case registered with a runner; Run runs it.
type Defined[C any, E event.Event] struct {
	runner *Runner
	uc     phases[C, E]
	name   string
	policy ConflictPolicy
}

// phases is what the runner calls: the first two phases of every use case, and the rest (Execute,
// or Load, AuthorizeLoaded and Execute) as one step that records which phase it is in, so a failure
// carries that phase's code.
type phases[C any, E event.Event] interface {
	Validate(ctx context.Context, cx fw.Context, cmd C) error
	Authorize(ctx context.Context, cx fw.Context, cmd C) (Grant, error)
	// run executes after Authorize; it sets *step before each phase it calls.
	run(ctx context.Context, cx fw.Context, cmd Authorized[C], db database.Conn, step *string) (*Plan[E], error)
}

// plain adapts a [UseCase] to the runner's phases.
type plain[C any, E event.Event] struct{ UseCase[C, E] }

func (p plain[C, E]) run(ctx context.Context, cx fw.Context, cmd Authorized[C], db database.Conn, step *string) (*Plan[E], error) {
	*step = stepExecute
	return p.Execute(ctx, cx, cmd, db)
}

// Define registers a use case with the runner under name, which names it in logs, metrics and the
// audit row. It fails for a zero name or a zero policy.
func Define[C any, E event.Event](r *Runner, name Name, uc UseCase[C, E], opts ...DefineOption) (*Defined[C, E], error) {
	return define[C, E](r, name, plain[C, E]{uc}, opts)
}

func define[C any, E event.Event](r *Runner, name Name, uc phases[C, E], opts []DefineOption) (*Defined[C, E], error) {
	if r == nil {
		return nil, fmt.Errorf("usecase.Define: no runner")
	}
	if name.IsZero() {
		return nil, fmt.Errorf("usecase.Define: the use case has the zero Name")
	}
	d := definition{policy: Fail()}
	for _, o := range opts {
		o(&d)
	}
	if d.policy.attempts < 1 {
		return nil, fmt.Errorf("usecase.Define %s: the zero ConflictPolicy (use Fail or Retry)", name)
	}
	return &Defined[C, E]{runner: r, uc: uc, name: name.String(), policy: d.policy}, nil
}

// Name returns the use case's name.
func (d *Defined[C, E]) Name() string { return d.name }

// Run runs the use case (write-path contract section 4) and returns the committed result event,
// or an error that is always a *Error: a failure the use case reported, or INTERNAL with the
// step's code. It never panics for an expected outcome; a panic inside a phase is recovered as
// INTERNAL.
func (d *Defined[C, E]) Run(ctx context.Context, cx fw.Context, cmd C) (Committed[E], error) {
	return d.run(ctx, cx, cmd, nil)
}

// RunJoined runs the use case inside the caller's transaction instead of its own (write-path
// contract 4a, owner decision 3): the plan's writes, the events and the audit row go on joined's
// connection under a savepoint, and are committed or rolled back when the caller commits or rolls
// back. Committed then means "applied in your transaction". A stale aggregate, a serialization
// failure, a deadlock, a unique violation or any failed step rolls the attempt back to the savepoint,
// so the caller's earlier work survives and its transaction stays usable; the result and the
// conflict policy are those of [Defined.Run], and a retry runs the whole attempt again on the same
// transaction. The runner never begins, commits or rolls back the caller's transaction. The
// isolation level is the caller's: retrying a conflict assumes READ COMMITTED (what
// logres.Once uses).
//
// The reads join too (contract 4a, amended 2026-12-20). The savepoint is taken before Load and
// Execute, and the [database.Conn] they are handed is joined's connection: a read sees what the
// caller's transaction already wrote (two joined runs on one record in one transaction both find
// the version the first one left), takes no second connection from the pool, and when it fails the
// attempt is rolled back to the savepoint like a failed write. A use case that reads through a pool
// it kept instead of the Conn it was handed reads outside the transaction: do not.
//
// A step made with [AfterCommit] runs once the caller's transaction is committed, and never when
// it rolls back: the runner hands the functions to joined, and the helper that owns the transaction
// runs them after its commit.
//
// joined is the *database.Tx a framework helper hands its work (logres.Once); only the
// framework makes one, so an arbitrary connection cannot be passed and, unlike Java's autocommit
// argument error, there is no such misuse to report. A nil joined is a programming error, returned
// as a plain error (not a *Error). (Go has no generic methods, so this is on the defined use case
// rather than on Runner.)
func (d *Defined[C, E]) RunJoined(ctx context.Context, cx fw.Context, cmd C, joined *database.Tx) (Committed[E], error) {
	if joined == nil {
		return Committed[E]{}, errors.New("usecase: RunJoined needs the transaction of a framework helper such as logres.Once")
	}
	return d.run(ctx, cx, cmd, joined)
}

// Plan runs the defined use case's planning phases (Validate, and for a LoadedUseCase Load and
// AuthorizeLoaded, then Execute) without opening or committing a transaction, so a composite
// command can combine plans from multiple use cases with [Plan.Merge] and commit them atomically.
//
// auth must be the outer command's [Authorized] proof; a nil or zero AuthorizedProof fails closed
// with AUTHORIZATION / NOT_AUTHORIZED. Use [Defined.PlanAuthorized] to also run this use case's
// own Authorize phase.
//
// db is the connection the outer Execute was handed, passed on: the inner use case then reads where
// the outer one does, the caller's transaction included when the outer run joined one.
func (d *Defined[C, E]) Plan(ctx context.Context, cx fw.Context, auth AuthorizedProof, db database.Conn, cmd C) (*Plan[E], error) {
	return planPhases(ctx, cx, auth, db, d.uc, cmd, false)
}

// PlanAuthorized runs all planning phases of the defined use case including its own Authorize
// phase (Validate, Authorize, [Load, AuthorizeLoaded], Execute) without opening or committing a
// transaction. db is the connection the outer Execute was handed, as for [Defined.Plan].
func (d *Defined[C, E]) PlanAuthorized(ctx context.Context, cx fw.Context, db database.Conn, cmd C) (*Plan[E], error) {
	return planPhases(ctx, cx, nil, db, d.uc, cmd, true)
}

// PlanOf plans a [UseCase] without binding it to a runner or opening a transaction: Validate then
// Execute, using the outer command's [Authorized] proof. Combine the returned plan with others via
// [Plan.Merge] so the runner commits them in one transaction.
func PlanOf[C any, E event.Event](ctx context.Context, cx fw.Context, auth AuthorizedProof, db database.Conn, uc UseCase[C, E], cmd C) (*Plan[E], error) {
	return planPhases[C, E](ctx, cx, auth, db, plain[C, E]{uc}, cmd, false)
}

// PlanAuthorizedOf plans a [UseCase] without binding it to a runner or opening a transaction,
// running its own Validate, Authorize, and Execute phases.
func PlanAuthorizedOf[C any, E event.Event](ctx context.Context, cx fw.Context, db database.Conn, uc UseCase[C, E], cmd C) (*Plan[E], error) {
	return planPhases[C, E](ctx, cx, nil, db, plain[C, E]{uc}, cmd, true)
}

// PlanLoadedOf plans a [LoadedUseCase] without binding it to a runner or opening a transaction:
// Validate, Load, AuthorizeLoaded, then Execute, using the outer command's [Authorized] proof.
func PlanLoadedOf[C any, E event.Event, L any](ctx context.Context, cx fw.Context, auth AuthorizedProof, db database.Conn, uc LoadedUseCase[C, E, L], cmd C) (*Plan[E], error) {
	return planPhases[C, E](ctx, cx, auth, db, loadedPhases[C, E, L]{uc}, cmd, false)
}

// PlanLoadedAuthorizedOf plans a [LoadedUseCase] without binding it to a runner or opening a
// transaction, running Validate, Authorize, Load, AuthorizeLoaded, and Execute.
func PlanLoadedAuthorizedOf[C any, E event.Event, L any](ctx context.Context, cx fw.Context, db database.Conn, uc LoadedUseCase[C, E, L], cmd C) (*Plan[E], error) {
	return planPhases[C, E](ctx, cx, nil, db, loadedPhases[C, E, L]{uc}, cmd, true)
}

// Run runs a [UseCase] directly through r under name, in its own transaction (with optional [WithConflictPolicy]).
// The use case itself never owns a transaction or conflict policy.
func Run[C any, E event.Event](ctx context.Context, r *Runner, cx fw.Context, name Name, uc UseCase[C, E], cmd C, opts ...DefineOption) (Committed[E], error) {
	d, err := Define(r, name, uc, opts...)
	if err != nil {
		return Committed[E]{}, internal("USECASE_MISCONFIGURED", err)
	}
	return d.Run(ctx, cx, cmd)
}

// RunJoined runs a [UseCase] directly through r inside the caller's transaction under a savepoint.
func RunJoined[C any, E event.Event](ctx context.Context, r *Runner, cx fw.Context, name Name, uc UseCase[C, E], cmd C, joined *database.Tx, opts ...DefineOption) (Committed[E], error) {
	d, err := Define(r, name, uc, opts...)
	if err != nil {
		return Committed[E]{}, internal("USECASE_MISCONFIGURED", err)
	}
	return d.RunJoined(ctx, cx, cmd, joined)
}

// RunLoaded runs a [LoadedUseCase] directly through r in its own transaction.
func RunLoaded[C any, E event.Event, L any](ctx context.Context, r *Runner, cx fw.Context, name Name, uc LoadedUseCase[C, E, L], cmd C, opts ...DefineOption) (Committed[E], error) {
	d, err := DefineLoaded(r, name, uc, opts...)
	if err != nil {
		return Committed[E]{}, internal("USECASE_MISCONFIGURED", err)
	}
	return d.Run(ctx, cx, cmd)
}

// RunLoadedJoined runs a [LoadedUseCase] directly through r inside the caller's transaction under a savepoint.
func RunLoadedJoined[C any, E event.Event, L any](ctx context.Context, r *Runner, cx fw.Context, name Name, uc LoadedUseCase[C, E, L], cmd C, joined *database.Tx, opts ...DefineOption) (Committed[E], error) {
	d, err := DefineLoaded(r, name, uc, opts...)
	if err != nil {
		return Committed[E]{}, internal("USECASE_MISCONFIGURED", err)
	}
	return d.RunJoined(ctx, cx, cmd, joined)
}

func planPhases[C any, E event.Event](ctx context.Context, cx fw.Context, auth AuthorizedProof, db database.Conn, uc phases[C, E], cmd C, runAuthorize bool) (*Plan[E], error) {
	if cx.IsZero() {
		return nil, internal("NO_CONTEXT", fw.ErrZeroContext)
	}
	if !runAuthorize && (auth == nil || !auth.isAuthorized()) {
		return nil, Authorization(MustErrorCode("NOT_AUTHORIZED"), "Not authorized.")
	}
	if err := uc.Validate(ctx, cx, cmd); err != nil {
		return nil, err
	}
	if runAuthorize {
		grant, err := uc.Authorize(ctx, cx, cmd)
		if err != nil {
			return nil, err
		}
		if !grant.ok {
			return nil, Authorization(MustErrorCode("NOT_AUTHORIZED"), "Not authorized.")
		}
	}
	step := stepExecute
	plan, err := uc.run(ctx, cx, Authorized[C]{cmd: cmd, ok: true}, db, &step)
	if err != nil {
		return nil, err
	}
	if plan == nil {
		return nil, internal(step, errors.New("no plan"))
	}
	return plan, nil
}

func (d *Defined[C, E]) run(ctx context.Context, cx fw.Context, cmd C, joined *database.Tx) (Committed[E], error) {
	start := d.runner.clock.Now()
	ctx, span := trace.Start(ctx, "usecase "+d.name) // one span per run; a conflict retry is an event on it
	ev, noChange, reason, err := run(ctx, d, cx, cmd, joined)
	outcome := "committed"
	if err != nil {
		outcome = lower(err.Kind().String())
	} else if noChange {
		outcome = "no_change"
	}
	endSpan(span, outcome, err)
	d.runner.runs.With(d.name, outcome).Inc()
	d.runner.durations.With(d.name).Record(d.runner.clock.Now().Sub(start))
	if err != nil {
		return Committed[E]{}, err
	}
	return Committed[E]{event: ev, ok: true, noChange: noChange, reason: reason}, nil
}

// endSpan records how the run ended. Only an INTERNAL failure is an error on the span: a
// validation failure, a refusal, a business rule, NotFound, a conflict and NoChange are outcomes
// (tracing contract section 6.3). The span carries the error's code and kind and the Go type of what
// failed underneath, never the cause's text.
func endSpan(span *trace.Span, outcome string, err *Error) {
	span.SetAttr(trace.String("fw.usecase.outcome", outcome))
	if err != nil {
		span.SetAttr(trace.String("fw.usecase.code", err.Code()))
		if err.Kind() == KindInternal {
			span.Fail(err)
			if cause := err.Unwrap(); cause != nil {
				span.SetAttr(trace.String(trace.AttrErrorType, errlog.Type(cause)))
			}
		}
	}
	span.End()
}

func lower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}
