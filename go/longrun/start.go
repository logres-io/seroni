package longrun

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

var idPrefix = fw.MustIDPrefix(IDPrefix)

// AuditEntityType is the entity type of a run in the audit row of the use case that started it,
// when that use case's plan has no aggregate step of its own.
const AuditEntityType = "LongRun"

// The codes a start is refused with.
const (
	// CodeLimit is the BUSINESS_RULE code of a start refused because the client already has the
	// kind's MaxActive runs queued or running.
	CodeLimit = "LONG_RUN_LIMIT"
	// CodeParamsTooLarge is the VALIDATION code of a start whose parameters are larger than
	// longrun.max-checkpoint-bytes.
	CodeParamsTooLarge = "LONG_RUN_PARAMS_TOO_LARGE"
)

// Started is a run that a use case is about to start: its id, and the one plan step that writes it.
// Nothing exists until the plan the step is in commits.
type Started struct {
	id   string
	step usecase.Step
}

// ID returns the id the run will have: run_<TSID>. Put it in the use case's event so that the
// caller can answer where the run is.
func (s Started) ID() string { return s.id }

// Step returns the plan step that starts the run: give it to usecase.NewPlan. In the attempt's
// transaction it refuses with BUSINESS_RULE / LONG_RUN_LIMIT when the client already has the kind's
// MaxActive runs queued or running, inserts the record as QUEUED, and writes the dispatch job that
// runs it and the timer of its time limit to the outbox. The record and its jobs therefore exist
// exactly when the use case's change committed.
func (s Started) Step() usecase.Step { return s.step }

// Start prepares a run of kind k with params, for the client of cx, started by cx's principal. Call
// it in a use case's Execute and put [Started.Step] in the plan. It writes nothing itself.
//
// It fails when the kind has no step function ([Handle]), when nothing delivers the runs' jobs
// (logres.ServeLongRuns was not called or the FlowCatalyst module is disabled, and the module
// was not built with [WithLocalDelivery]), and,
// as a *usecase.Error (VALIDATION / LONG_RUN_PARAMS_TOO_LARGE), when the parameters are larger than
// longrun.max-checkpoint-bytes.
func Start[P, C, R any](r *Runs, cx fw.Context, k Kind[P, C, R], params P) (Started, error) {
	if cx.IsZero() {
		return Started{}, fw.ErrZeroContext
	}
	if k.spec == nil {
		return Started{}, errors.New("longrun: Start needs a kind made by longrun.NewKind")
	}
	w := r.work(k.spec.name)
	if w == nil {
		return Started{}, fmt.Errorf("longrun: the kind '%s' has no step function in this application (longrun.Handle in the build function)", k.spec.name)
	}
	if _, _, ok := r.endpoint(); !ok {
		return Started{}, errors.New("longrun: nothing delivers the runs' dispatch jobs: call logres.ServeLongRuns in the build function (a run cannot be started while the Logres module is disabled, unless APP_ENV is local or test and the module is built with longrun.WithLocalDelivery)")
	}
	text, err := encode(params)
	if err != nil {
		return Started{}, fmt.Errorf("longrun: the parameters of a '%s' run cannot be written as JSON: %w", k.spec.name, err)
	}
	if len(text) > r.limits.maxCheckpoint {
		return Started{}, usecase.Validation(usecase.MustErrorCode(CodeParamsTooLarge),
			"The request is too large to be run in the background.")
	}
	// the limits are those of the kind as it was handled
	p := pending{runs: r, id: r.ids.Prefixed(idPrefix), spec: w.spec, params: text, cx: cx}
	// a module's statement, not an aggregate step: the run is the audit row's subject only when the
	// plan has no aggregate of the application's (contract section 5)
	step := usecase.StatementNaming(cx, usecase.Entity{Type: AuditEntityType, ID: p.id},
		func(ctx context.Context, tx *database.Tx) error { return start(ctx, tx, cx.Client(), p) })
	return Started{id: p.id, step: step}, nil
}

// pending is a run that is not written yet: what the start step writes.
type pending struct {
	runs   *Runs
	id     string
	spec   *kindSpec
	params string
	cx     fw.Context
}

// start is the start step (contract section 5): the limit, the record, the two jobs. A run is
// only ever inserted by a plan: it is read by [Runs.Read] and changed by the worker, never by a use
// case's Update or Delete.
func start(ctx context.Context, tx *database.Tx, client fw.ClientID, p pending) error {
	r := p.runs
	conn := tx.Conn()
	if _, err := conn.Exec(ctx, lockKind, client.String(), p.spec.name); err != nil {
		return err
	}
	var active int
	if err := conn.QueryRow(ctx, countActive, client.String(), p.spec.name).Scan(&active); err != nil {
		return err
	}
	if active >= p.spec.maxActive {
		return usecase.BusinessRule(usecase.MustErrorCode(CodeLimit),
			"Too many of these are already in progress. Wait for one to finish, or cancel one.").
			WithDetails(map[string]string{"kind": p.spec.name, "limit": strconv.Itoa(p.spec.maxActive)})
	}
	now := r.clock.Now()
	deadline := now.Add(p.spec.timeLimit)
	var principal *string
	if pr, ok := p.cx.Principal(); ok {
		s := pr.String()
		principal = &s
	}
	if _, err := conn.Exec(ctx, insertRun, p.id, client.String(), p.spec.name, principal,
		p.cx.Correlation().String(), now, deadline, p.params); err != nil {
		return err
	}
	workJob, err := r.workJob(p.spec.name, p.id, 1, time.Time{})
	if err != nil {
		return err
	}
	timer, err := r.deadlineJob(p.spec.name, p.id, deadline)
	if err != nil {
		return err
	}
	return r.outbox.WriteDispatchJobs(ctx, tx, p.cx, []usecase.DispatchJob{workJob, timer})
}

// Delivery is the payload of a run's dispatch job: which run, and either the number of the job in
// charge (Seq) or the mark of the deadline timer.
type Delivery struct {
	// Run is the run's id.
	Run string `json:"run"`
	// Seq is the job's number: it may run the next step while it equals the record's.
	Seq int `json:"seq,omitzero"`
	// Deadline marks the timer that fails a run still unfinished at its time limit.
	Deadline bool `json:"deadline,omitzero"`
}

// workJob is the job that runs steps of a run: seq says which job it is; a zero at delivers at once.
func (r *Runs) workJob(kind, run string, seq int, at time.Time) (usecase.DispatchJob, error) {
	app, target, _ := r.endpoint()
	opts := []usecase.JobOption{
		usecase.JSONPayload(Delivery{Run: run, Seq: seq}),
		usecase.MessageGroup(run),
		usecase.IdempotencyKey(run + ":" + strconv.Itoa(seq)),
		usecase.ExternalID(run),
	}
	if !at.IsZero() {
		opts = append(opts, usecase.ScheduledFor(at))
	}
	if r.pool != "" {
		opts = append(opts, usecase.DispatchPoolID(r.pool))
	}
	return usecase.NewDispatchJob(app+":long-run:"+kind, target, opts...)
}

// deadlineJob is the durable timer of a run's time limit. It is in no message group: a job held
// until its time must not hold up the run's other jobs.
func (r *Runs) deadlineJob(kind, run string, at time.Time) (usecase.DispatchJob, error) {
	app, target, _ := r.endpoint()
	opts := []usecase.JobOption{
		usecase.JSONPayload(Delivery{Run: run, Deadline: true}),
		usecase.IdempotencyKey(run + ":deadline"),
		usecase.ExternalID(run),
		usecase.ScheduledFor(at),
	}
	if r.pool != "" {
		opts = append(opts, usecase.DispatchPoolID(r.pool))
	}
	return usecase.NewDispatchJob(app+":long-run:"+kind, target, opts...)
}
