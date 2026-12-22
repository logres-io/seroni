package usecase

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/internal/pushrow"
	"seroni.logres.io/go/metrics"
	"seroni.logres.io/go/trace"
)

// The step codes of INTERNAL failures (write-path contract section 4).
const (
	stepValidate  = "VALIDATE"
	stepAuthorize = "AUTHORIZE"
	stepLoad      = "LOAD"
	stepExecute   = "EXECUTE"
	stepBegin     = "BEGIN"
	stepPersist   = "PERSIST"
	stepOutbox    = "OUTBOX"
	stepAudit     = "AUDIT"
	stepCommit    = "COMMIT"
	stepSavepoint = "SAVEPOINT" // the release of a joined run's savepoint
)

// Runner applies use cases' plans atomically on the default database instance: the only place
// that begins, commits or rolls back a use case's transaction. Safe for concurrent use.
type Runner struct {
	db        *database.DB
	outbox    *OutboxWriter
	clock     fw.Clock
	log       *slog.Logger
	wait      func(ctx context.Context, d time.Duration) error
	runs      *metrics.Counter
	durations *metrics.Timer
	pushMax   int // push.max-data-bytes
}

// RunnerOption configures [NewRunner].
type RunnerOption func(*Runner)

// WithWait replaces how the runner waits between attempts of a retried use case (tests). The
// function returns ctx's error when ctx ends first.
func WithWait(wait func(ctx context.Context, d time.Duration) error) RunnerOption {
	return func(r *Runner) { r.wait = wait }
}

// NewRunner returns the runner writing to db (the default instance) and to its outbox, with the
// application's clock, ids, logger and metrics (fw_usecase_runs_total,
// fw_usecase_duration_seconds). d is the outbox module's declaration, the proof that the outbox
// migrations are part of the application.
func NewRunner(b *fw.Boot, d *Declared, db *database.DB, opts ...RunnerOption) (*Runner, error) {
	if d == nil || db == nil {
		return nil, errors.New("usecase.NewRunner needs the outbox declaration and a database")
	}
	runs, err := b.Metrics().Counter("fw_usecase_runs_total",
		"Use case runs by use case and outcome: committed, or the failure's kind.", "usecase", "outcome")
	if err != nil {
		return nil, err
	}
	durations, err := b.Metrics().Timer("fw_usecase_duration_seconds",
		"Use case run duration, all attempts included.", "usecase")
	if err != nil {
		return nil, err
	}
	r := &Runner{
		db: db, outbox: NewOutboxWriter(b.Ids(), b.Clock()), clock: b.Clock(), log: b.Logger("usecase"),
		wait: sleep, runs: runs, durations: durations, pushMax: pushrow.DefaultMaxDataBytes,
	}
	for _, o := range opts {
		o(r)
	}
	return r, nil
}

func sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// errConflict marks an attempt that met a conflict (stale aggregate, 40001, 40P01).
var errConflict = errors.New("conflict")

func run[C any, E event.Event](ctx context.Context, d *Defined[C, E], cx fw.Context, cmd C, joined *database.Tx) (E, bool, string, *Error) {
	var zero E
	r := d.runner
	if cx.IsZero() {
		r.log.ErrorContext(ctx, "BUG: use case run with the zero Context", slog.String("usecase", d.name))
		return zero, false, "", logged("NO_CONTEXT", fw.ErrZeroContext)
	}
	log := r.log.With(slog.String("usecase", d.name)).With(attrsAny(cx.LogAttrs())...)
	if c, ok := trace.FromContext(ctx); ok { // the run's lines are logged without ctx, so say which trace they belong to
		log = log.With(slog.String("trace_id", c.TraceID.String()), slog.String("span_id", c.SpanID.String()))
	}
	for attempt := 1; ; attempt++ {
		ev, noChange, reason, err := attemptOnce(ctx, d, cx, cmd, log, joined)
		if !errors.Is(err, errConflict) {
			var ue *Error
			if err != nil {
				ue, _ = AsError(err)
			}
			return ev, noChange, reason, ue
		}
		if attempt >= d.policy.attempts {
			log.InfoContext(ctx, "use case conflicted; giving up", slog.Int("attempt", attempt), slog.Int("attempts", d.policy.attempts))
			return zero, false, "", staleAggregate()
		}
		log.DebugContext(ctx, "use case conflicted; running again", slog.Int("attempt", attempt))
		trace.SpanFromContext(ctx).Event("retry", trace.Int("attempt", int64(attempt)))
		factor := 0.5 + rand.Float64() //nolint:gosec // jitter needs no cryptographic randomness
		if err := r.wait(ctx, time.Duration(float64(d.policy.backoff)*factor)); err != nil {
			return zero, false, "", internal("INTERRUPTED", err)
		}
	}
}

// attemptOnce runs one attempt. It returns the event (or noChange=true), a *Error, or errConflict.
func attemptOnce[C any, E event.Event](ctx context.Context, d *Defined[C, E], cx fw.Context, cmd C, log *slog.Logger, joined *database.Tx) (ev E, noChange bool, reason string, err error) {
	var zero E
	step := stepValidate
	defer func() {
		if p := recover(); p != nil {
			pe := errlog.Recovered(p)
			log.Error("use case panicked", slog.String("step", step), slog.Any("panic", p), slog.String(errlog.KeyStack, pe.Stack))
			ev, noChange, reason, err = zero, false, "", logged(step, pe)
		}
	}()
	if err := d.uc.Validate(ctx, cx, cmd); err != nil {
		return zero, false, "", failure(log, step, err)
	}
	step = stepAuthorize
	grant, err := d.uc.Authorize(ctx, cx, cmd)
	if err != nil {
		return zero, false, "", failure(log, step, err)
	}
	if !grant.ok {
		log.WarnContext(ctx, "Authorize returned the zero Grant without an error; refusing")
		return zero, false, "", Authorization(MustErrorCode("NOT_AUTHORIZED"), "Not authorized.")
	}
	if joined != nil {
		return attemptJoined(ctx, d, cx, cmd, log, &step, joined)
	}
	// a run of its own reads on the database instance, outside the transaction it begins to write
	plan, err := planned(ctx, d, cx, cmd, d.runner.db, log, &step)
	if err != nil {
		return zero, false, "", err
	}
	if plan.noChange {
		return zero, true, plan.reason, nil
	}
	ev, err = persist(ctx, d, cx, cmd, plan, log, &step)
	return ev, false, "", err
}

// planned runs the phases after Authorize (Execute, or Load, the record check and Execute) reading
// through db, and checks the plan they return. The plan is never nil when the error is.
func planned[C any, E event.Event](ctx context.Context, d *Defined[C, E], cx fw.Context, cmd C, db database.Conn, log *slog.Logger, step *string) (*Plan[E], error) {
	plan, err := d.uc.run(ctx, cx, Authorized[C]{cmd: cmd, ok: true}, db, step)
	if err != nil {
		return nil, failure(log, *step, err)
	}
	if plan == nil {
		log.ErrorContext(ctx, "BUG: Execute returned no plan and no error")
		return nil, logged(*step, errors.New("no plan"))
	}
	if plan.mergeErr != nil {
		log.ErrorContext(ctx, "BUG: invalid plan merge", slog.String("error", plan.mergeErr.Error()))
		return nil, logged("MERGE_INTO_NO_CHANGE", plan.mergeErr)
	}
	if plan.noChange {
		if len(plan.steps) > 0 || len(plan.events) > 0 || len(plan.jobs) > 0 {
			log.ErrorContext(ctx, "BUG: a NoChange plan must not carry steps, events or dispatch jobs")
			return nil, logged(*step, errors.New("no-change plan carries writes"))
		}
		return plan, nil
	}
	for _, e := range plan.events {
		if e == nil || e.Metadata().IsZero() {
			log.ErrorContext(ctx, "BUG: a planned event has no metadata (use an event.Factory)")
			return nil, logged(*step, errors.New("event without metadata"))
		}
	}
	aggregates, appends, named := 0, 0, 0
	for _, s := range plan.steps {
		if s == nil {
			log.ErrorContext(ctx, "BUG: the plan has a nil step")
			return nil, logged(*step, errors.New("nil step"))
		}
		if p, ok := s.(pushStep); ok {
			if err := d.runner.checkPush(p); err != nil {
				log.ErrorContext(ctx, "BUG: a push breaks the push contract (section 1)", slog.String("error", err.Error()))
				return nil, logged("INVALID_PUSH", err)
			}
			continue
		}
		if it, ok := s.(itemStep); ok {
			if err := it.check(); err != nil {
				log.ErrorContext(ctx, "BUG: an outbox item step is malformed", slog.String("error", err.Error()))
				return nil, logged("INVALID_OUTBOX_ITEM", err)
			}
			continue
		}
		if _, ok := s.(afterCommitStep); ok {
			continue
		}
		if st, ok := s.(statementStep); ok {
			if code, err := st.check(cx); err != nil {
				log.ErrorContext(ctx, "BUG: a statement step is malformed", slog.String("error", err.Error()))
				return nil, logged(code, err)
			}
			if st.named {
				named++
			}
			continue
		}
		client, _, isAggregate := s.aggregate()
		if !isAggregate {
			appends++
			continue
		}
		aggregates++
		if client != cx.Client() {
			log.ErrorContext(ctx, "BUG: the plan writes an aggregate of another client", slog.String("aggregate_client", client.String()))
			return nil, logged("CROSS_CLIENT_WRITE", nil)
		}
	}
	if aggregates == 0 && named == 0 && appends > 0 {
		log.ErrorContext(ctx, "BUG: a plan of appends only: usecase.Append writes rows that belong to an aggregate change, "+
			"and the audit row names that aggregate; add its Insert, Update or Delete to the plan")
		return nil, logged("APPEND_ONLY_PLAN", errors.New("a plan of appends only"))
	}
	return plan, nil
}

func persist[C any, E event.Event](ctx context.Context, d *Defined[C, E], cx fw.Context, cmd C, plan *Plan[E], log *slog.Logger, step *string) (E, error) {
	var zero E
	r := d.runner
	*step = stepBegin
	// begun through dbtx.Own: the commit runs the after-commit functions of a use case that a
	// step ran joined to this transaction
	tx, err := dbtx.Own(r.db.Pool()).BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return zero, failure(log, *step, err)
	}
	committed := false
	defer func() {
		if !committed {
			_ = tx.Rollback(context.WithoutCancel(ctx))
		}
	}()
	wrapped := dbtx.New(tx)
	if ok, err := write(ctx, d, cx, cmd, plan, wrapped, log, step); err != nil {
		return zero, err
	} else if !ok {
		return zero, errConflict
	}
	*step = stepCommit
	if err := tx.Commit(ctx); err != nil {
		return zero, failure(log, *step, err)
	}
	committed = true
	for _, fn := range afterCommitFuncs(ctx, plan.steps, log) {
		fn()
	}
	return plan.first, nil
}

// failure classifies an error from a step: a *Error is the result (an INTERNAL one is logged here,
// with its cause); a serialization failure or deadlock is a conflict; a unique violation is
// CONFLICT / UNIQUE_VIOLATION; anything else is INTERNAL with the step's code, the cause logged
// (errlog.Attrs: its text, its Go type) and never shown.
func failure(log *slog.Logger, step string, err error) error {
	if pg, ok := errors.AsType[*pgconn.PgError](err); ok {
		switch pg.Code {
		case "40001", "40P01":
			log.Debug("use case hit a conflict", slog.String("sqlstate", pg.Code), slog.String("step", step))
			return errConflict
		case "23505":
			log.Debug("use case violated a unique constraint", slog.String("step", step))
			e := Conflict(MustErrorCode("UNIQUE_VIOLATION"), "A record with the same unique value already exists.")
			if pg.ConstraintName != "" {
				e = e.WithDetails(map[string]string{"constraint": pg.ConstraintName})
			}
			return e
		}
	}
	if ue, ok := AsError(err); ok {
		if ue.kind != KindInternal || ue.reported {
			return ue
		}
		// an INTERNAL the application made: logged here, once, with its cause and where it was made
		log.Error("use case failed", append([]any{slog.String("step", step)}, errlog.Args(err)...)...)
		return ue.asReported()
	}
	log.Error("use case failed", append([]any{slog.String("step", step)}, errlog.Args(err)...)...)
	return logged(step, err)
}

func staleAggregate() *Error {
	return Conflict(MustErrorCode("STALE_AGGREGATE"), "The record was changed by someone else; reload it and try again.")
}

// auditEntry builds the audit row's entry: the entity from the first aggregate step (an append is
// never the subject), or from the first event's subject when the plan has no step
// (domain.aggregate.id).
func auditEntry[C any, E event.Event](operation string, cx fw.Context, cmd C, plan *Plan[E], now time.Time) AuditEntry {
	first := plan.first.Metadata()
	var entity Entity
	if e, ok := firstAggregate(plan.steps); ok {
		entity = e
	} else if e, ok := namedSubject(plan.steps); ok {
		entity = e
	} else {
		parts := strings.SplitN(first.Subject(), ".", 3)
		if len(parts) == 3 {
			entity = Entity{Type: parts[1], ID: parts[2]}
		} else {
			entity = Entity{Type: first.Subject(), ID: first.Subject()}
		}
	}
	entry := AuditEntry{
		EntityType: entity.Type, EntityID: entity.ID, Operation: operation,
		PerformedAt: now, Source: first.Source(), CorrelationID: cx.Correlation().String(), Client: cx.Client(),
	}
	if a, ok := any(cmd).(AuditData); ok {
		entry.Data = a.AuditData()
		entry.HasData = true
	}
	if p, ok := cx.Principal(); ok {
		entry.PrincipalID = p.String()
	}
	if a, ok := cx.Actor(); ok {
		entry.OperatorID, entry.OperatorType = a.ID, a.Type
	}
	if app, ok := cx.Application(); ok {
		entry.ApplicationCode = app.String()
	}
	return entry
}

// firstAggregate is the audit row's subject: the first aggregate step, wherever it sits among
// the module steps.
func firstAggregate(steps []Step) (Entity, bool) {
	for _, s := range steps {
		if _, e, ok := s.aggregate(); ok {
			return e, true
		}
	}
	return Entity{}, false
}

// namedSubject is the subject of a plan without an aggregate step: the first module statement
// that names one ([StatementNaming]).
func namedSubject(steps []Step) (Entity, bool) {
	for _, s := range steps {
		if st, ok := s.(statementStep); ok && st.named {
			return st.subject, true
		}
	}
	return Entity{}, false
}

func attrsAny(attrs []slog.Attr) []any {
	out := make([]any, len(attrs))
	for i, a := range attrs {
		out[i] = a
	}
	return out
}

// write applies the plan's steps in order (a push as a PUSH row of outbox_messages, step code PUSH; an
// outbox item as a row of outbox_messages, step code OUTBOX; an after-commit step is skipped), then the events, the dispatch jobs and the audit row on
// tx, setting *step before each. false means an aggregate was stale (a conflict). The caller owns the
// transaction: begin, commit or release, and rollback.
func write[C any, E event.Event](ctx context.Context, d *Defined[C, E], cx fw.Context, cmd C, plan *Plan[E], tx *database.Tx, log *slog.Logger, step *string) (bool, error) {
	r := d.runner
	*step = stepPersist
	for _, s := range plan.steps {
		if p, isPush := s.(pushStep); isPush {
			*step = stepPush
			if err := r.writePush(ctx, tx, cx, p); err != nil {
				return false, failure(log, *step, err)
			}
			*step = stepPersist
			continue
		}
		if it, isItem := s.(itemStep); isItem {
			*step = stepOutbox
			if err := r.writeItem(ctx, tx, cx, it); err != nil {
				return false, failure(log, *step, err)
			}
			*step = stepPersist
			continue
		}
		if _, isAfter := s.(afterCommitStep); isAfter {
			continue // run once the writes are committed: by persist, or by the owner of a joined run's transaction
		}
		ok, err := s.apply(ctx, tx)
		if err != nil {
			return false, failure(log, *step, err)
		}
		if !ok {
			return false, nil
		}
	}
	*step = stepOutbox
	if err := r.outbox.WriteEvents(ctx, tx, cx, plan.events); err != nil {
		return false, failure(log, *step, err)
	}
	if len(plan.jobs) > 0 {
		if err := r.outbox.WriteDispatchJobs(ctx, tx, cx, plan.jobs); err != nil {
			return false, failure(log, *step, err)
		}
	}
	*step = stepAudit
	if err := r.outbox.WriteAudit(ctx, tx, auditEntry(d.name, cx, cmd, plan, r.clock.Now())); err != nil {
		return false, failure(log, *step, err)
	}
	return true, nil
}

// attemptJoined runs the rest of an attempt inside the caller's transaction (write-path contract
// 4a): the savepoint is taken first, then Load and Execute read on the caller's connection, then
// the plan is written there. A failed read, a failed write or a conflict rolls the attempt back to
// the savepoint, so the caller's earlier work is kept and its transaction stays usable. It never
// commits or rolls back the caller's transaction, and it takes no connection from the pool.
func attemptJoined[C any, E event.Event](ctx context.Context, d *Defined[C, E], cx fw.Context, cmd C, log *slog.Logger, step *string, joined *database.Tx) (E, bool, string, error) {
	var zero E
	*step = stepBegin
	if !dbtx.Defers(joined) {
		// only a framework helper makes a *database.Tx, so this is a helper that began its
		// transaction without dbtx.Own: the run's after-commit functions would never run
		log.ErrorContext(ctx, "BUG: RunJoined on a transaction that does not run after-commit functions")
		return zero, false, "", logged(*step, errors.New("the joined transaction does not run after-commit functions"))
	}
	sp, err := dbtx.Raw(joined).Begin(ctx) // a savepoint: pgx nests a Begin on a transaction
	if err != nil {
		return zero, false, "", failure(log, *step, err)
	}
	released := false
	defer func() { // also when a phase panics: attemptOnce recovers after this has run
		if !released {
			if err := sp.Rollback(context.WithoutCancel(ctx)); err != nil {
				log.Warn("rollback to savepoint failed", slog.String("error", err.Error()))
			}
		}
	}()
	attempt := dbtx.Savepoint(sp)
	plan, err := planned(ctx, d, cx, cmd, attempt.Conn(), log, step)
	if err != nil {
		return zero, false, "", err
	}
	if !plan.noChange {
		ok, err := write(ctx, d, cx, cmd, plan, attempt, log, step)
		if err != nil {
			return zero, false, "", err
		}
		if !ok {
			return zero, false, "", errConflict
		}
	}
	*step = stepSavepoint
	if err := sp.Commit(ctx); err != nil { // RELEASE SAVEPOINT
		return zero, false, "", failure(log, *step, err)
	}
	released = true
	if plan.noChange {
		return zero, true, plan.reason, nil
	}
	// The after-commit functions wait for the caller's commit, which the runner cannot see: they go
	// to the caller's transaction, whose owner runs them after it commits and drops them if it
	// rolls back. First those of a use case a step ran joined to this savepoint, then the plan's.
	dbtx.AfterCommit(joined, dbtx.TakeAfterCommit(attempt)...)
	dbtx.AfterCommit(joined, afterCommitFuncs(ctx, plan.steps, log)...)
	return plan.first, false, "", nil
}
