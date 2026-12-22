package workflow

import (
	"context"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/trace"
	"seroni.logres.io/go/usecase"
)

var errNoRows = pgx.ErrNoRows

const (
	busyDelay        = 2 * time.Second
	unknownKindDelay = 30 * time.Second
	maxDelay         = 5 * time.Minute
	recordTimeout    = 10 * time.Second
)

// Disposition tells the receiver whether to acknowledge or defer a delivery.
type Disposition struct {
	RetryIn time.Duration
}

func ack() Disposition { return Disposition{} }
func retryIn(d time.Duration) Disposition {
	return Disposition{RetryIn: min(max(d, time.Second), maxDelay)}
}

// Deliver advances a workflow run for one dispatch job delivery. Called by
// logres.ServeWorkflows, the local driver, and workflowtest.
func (w *Workflows) Deliver(ctx context.Context, cx fw.Context, d Delivery) (Disposition, error) {
	t, err := w.deliver(ctx, cx, d)
	return t.answer, err
}

// turn is what one step of a delivery came to.
type turn struct {
	again    bool
	answer   Disposition
	workflow string
	state    RunState
	current  StateName
	changed  bool
}

// visit is one visit of a delivery to the state a run is in: what the engine's functions work on
// together. The run's lock is held by tx; an external state's handler runs without one (tx is nil).
type visit struct {
	cx  fw.Context
	tx  pgx.Tx
	rec *runRecord
	// def, sd and meta are set once the run's state is about to be executed
	def  *workflowDef
	sd   *stateDef
	meta RunMeta
	// began is when the delivery began: its time budget counts from there
	began time.Time
	// startedAt and finishedAt are the attempt's own times, for the ledger
	startedAt, finishedAt time.Time
}

// cause is what made a wait state's transition: the signal taken, or its timeout. It is empty for the
// transition of any other state.
type cause struct {
	token, actor string
	timedOut     bool
}

func (w *Workflows) deliver(ctx context.Context, cx fw.Context, d Delivery) (turn, error) {
	if cx.IsZero() {
		return turn{}, fw.ErrZeroContext
	}
	if d.Run == "" {
		w.log.WarnContext(ctx, "workflow: delivery names no run; acknowledged")
		return turn{answer: ack()}, nil
	}
	span := trace.SpanFromContext(ctx)
	span.SetAttr(trace.String("fw.workflow.id", d.Run))
	began := w.clock.Now()
	for {
		t, err := w.turn(ctx, cx, d, began)
		if err != nil {
			return turn{}, err
		}
		if t.workflow != "" {
			span.SetAttr(
				trace.String("fw.workflow.kind", t.workflow),
				trace.String("fw.workflow.state", string(t.state)),
				trace.String("fw.workflow.current_state", string(t.current)),
			)
		}
		if !t.again {
			return t, nil
		}
	}
}

func (w *Workflows) turn(ctx context.Context, cx fw.Context, d Delivery, began time.Time) (turn, error) {
	// a state's handler is handed this transaction and may join a use case to it: begun through
	// dbtx.Own, its commit runs those use cases' after-commit functions and a rollback drops them
	tx, err := dbtx.Own(w.db.Pool()).Begin(ctx)
	if err != nil {
		return turn{}, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	var locked bool
	if err := tx.QueryRow(ctx, lockRunSQL, d.Run).Scan(&locked); err != nil {
		return turn{}, err
	}
	if !locked {
		return turn{answer: retryIn(busyDelay)}, nil
	}
	rec, err := readRun(ctx, tx, d.Run, cx.Client())
	if err != nil {
		return turn{}, err
	}
	if rec == nil {
		w.log.WarnContext(ctx, "workflow: delivery names a run this client does not have; acknowledged", "run", d.Run)
		return turn{answer: ack()}, nil
	}
	v := visit{cx: cx, tx: tx, rec: rec, began: began}
	here := turn{workflow: rec.workflow, state: rec.state, current: rec.currentState}
	if rec.startTraceparent != "" {
		trace.SpanFromContext(ctx).SetAttr(trace.String("fw.workflow.start_traceparent", rec.startTraceparent))
	}
	if rec.state.Terminal() {
		return here, nil
	}

	now := w.clock.Now()
	// Overall deadline delivery (may hop if > maxSleepHop).
	if d.Deadline {
		if rec.deadlineAt == nil {
			return here, nil
		}
		if now.Before(*rec.deadlineAt) {
			hop := w.hopTime(now, *rec.deadlineAt)
			if hop.Before(*rec.deadlineAt) || hop.Equal(*rec.deadlineAt) {
				job, err := w.deadlineJob(rec.workflow, rec.id, hop)
				if err != nil {
					return turn{}, err
				}
				if err := w.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
					return turn{}, err
				}
				if err := tx.Commit(ctx); err != nil {
					return turn{}, err
				}
				return here, nil
			}
			here.answer = retryIn(rec.deadlineAt.Sub(now))
			return here, nil
		}
		return w.endRun(ctx, v, StateFailed, CodeTimedOut, "Workflow exceeded its overall deadline.", "", now)
	}

	// Stale delivery seq guard (unless an immediate wake is due after a sleep/retry hop).
	if d.Seq > 0 && d.Seq < rec.dispatchSeq {
		return here, nil
	}
	if d.Seq > rec.dispatchSeq {
		w.log.ErrorContext(ctx, "workflow: delivery seq exceeds record seq; acknowledged", "run", rec.id, "seq", d.Seq, "record_seq", rec.dispatchSeq)
		return here, nil
	}

	// Cancel mark takes priority before running another state.
	if rec.cancelAt != nil {
		return w.endRun(ctx, v, StateCancelled, "", rec.cancelReason, rec.cancelBy, now)
	}
	// Overall run deadline check.
	if rec.deadlineAt != nil && !now.Before(*rec.deadlineAt) {
		return w.endRun(ctx, v, StateFailed, CodeTimedOut, "Workflow exceeded its overall deadline.", "", now)
	}

	def := w.def(rec.workflow)
	if def == nil {
		w.log.WarnContext(ctx, "workflow: this process has no definition for workflow; deferred", "run", rec.id, "workflow", rec.workflow)
		here.answer = retryIn(unknownKindDelay)
		return here, nil
	}

	// First transition from QUEUED -> RUNNING commits immediately so readers see RUNNING.
	if rec.state == StateQueued {
		if err := oneRow(tx.Exec(ctx, markRunningSQL, rec.id, rec.client.String(), now)); err != nil {
			return turn{}, err
		}
		rec.state = StateRunning
		rec.startedAt = &now
		if err := w.pushChanged(ctx, cx, tx, rec, now, true); err != nil {
			return turn{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return turn{}, err
		}
		w.started.With(rec.workflow).Inc()
		return turn{again: true, workflow: rec.workflow, state: StateRunning, current: rec.currentState, changed: true}, nil
	}

	// Handle SLEEPING / RETRYING wake-ups (including max-sleep-hop re-chaining!).
	if rec.state == StateSleeping || rec.state == StateRetrying {
		if rec.wakeAt != nil && now.Before(*rec.wakeAt) {
			if rec.wakeAt.Sub(now) > maxDelay {
				// Schedule the next sleep hop instead of holding defer loops.
				nextSeq := rec.dispatchSeq + 1
				if _, err := tx.Exec(ctx, `UPDATE fw_workflow_runs SET dispatch_seq = $3, updated_at = $4 WHERE id = $1 AND client_id = $2`,
					rec.id, rec.client.String(), nextSeq, now); err != nil {
					return turn{}, err
				}
				job, err := w.wakeJob(rec.workflow, rec.id, nextSeq, w.hopTime(now, *rec.wakeAt))
				if err != nil {
					return turn{}, err
				}
				if err := w.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
					return turn{}, err
				}
				if err := tx.Commit(ctx); err != nil {
					return turn{}, err
				}
				return here, nil
			}
			here.answer = retryIn(rec.wakeAt.Sub(now))
			return here, nil
		}
		// Wake time reached: mark RUNNING and proceed!
		if _, err := tx.Exec(ctx, `UPDATE fw_workflow_runs SET state = 'RUNNING', wake_at = NULL, updated_at = $3 WHERE id = $1 AND client_id = $2`,
			rec.id, rec.client.String(), now); err != nil {
			return turn{}, err
		}
		rec.state = StateRunning
		rec.wakeAt = nil
	}

	// Guard max transitions.
	if rec.transitions >= def.spec.maxTransitions {
		return w.endRun(ctx, v, StateFailed, CodeMaxTransitions, "Workflow exceeded its maximum number of transitions.", "", now)
	}

	sd := def.states[rec.currentState]
	if sd == nil {
		return w.endRun(ctx, v, StateFailed, CodeUnknownState, fmt.Sprintf("State %q is not defined.", rec.currentState), "", now)
	}

	attrs, err := readAttrs(ctx, tx, rec.id, rec.client)
	if err != nil {
		return turn{}, err
	}
	meta := RunMeta{
		id:          rec.id,
		workflow:    rec.workflow,
		version:     rec.version,
		state:       rec.currentState,
		startedBy:   rec.startedBy,
		transitions: rec.transitions,
		now:         now,
		createdAt:   rec.createdAt,
		pinnedFlags: decodePinnedFlags(rec.pinnedFlags),
		attributes:  attrs,
	}
	if rec.errorCode != "" && rec.errorStep != "" {
		meta.lastError = &LastError{State: StateName(rec.errorStep), Code: rec.errorCode, Message: rec.errorMessage}
	}

	v.def, v.sd, v.meta = def, sd, meta
	switch sd.kind {
	case StateKindTx:
		return w.execTxState(ctx, v)
	case StateKindWait:
		return w.execWaitState(ctx, v)
	case StateKindExternal:
		// External state runs OUTSIDE any DB transaction! Release this read tx first.
		v.tx = nil
		_ = tx.Rollback(context.WithoutCancel(ctx))
		return w.execExternalState(ctx, v)
	default:
		return w.endRun(ctx, v, StateFailed, CodeUnknownState, "Unsupported state kind.", "", now)
	}
}

func (w *Workflows) execTxState(ctx context.Context, v visit) (turn, error) {
	rec, sd := v.rec, v.sd
	stepCtx, span := trace.Start(ctx, "workflow.state "+string(sd.name),
		trace.String("fw.workflow.state_kind", string(sd.kind)),
		trace.Int("fw.workflow.attempt", int64(rec.stateAttempts+1)),
	)
	defer span.End()

	v.startedAt = w.clock.Now()
	tr, err := safelyTx(stepCtx, v.cx, v.tx, sd, v.meta, rec.data)
	v.finishedAt = w.clock.Now()
	w.stateTime.With(rec.workflow, string(sd.name)).Record(v.finishedAt.Sub(v.startedAt))

	if err != nil {
		span.Fail(err)
		_ = v.tx.Rollback(context.WithoutCancel(ctx))
		return w.handleStateFailure(ctx, v, err)
	}
	return w.applyTransition(ctx, v, tr, cause{})
}

func (w *Workflows) execExternalState(ctx context.Context, v visit) (turn, error) {
	rec, sd := v.rec, v.sd
	attempt := rec.stateAttempts + 1
	stepCtx, span := trace.Start(ctx, "workflow.state "+string(sd.name),
		trace.String("fw.workflow.state_kind", string(sd.kind)),
		trace.Int("fw.workflow.attempt", int64(attempt)),
	)
	defer span.End()

	v.startedAt = w.clock.Now()
	tr, err := callExternal(stepCtx, v.cx, sd, v.meta, attempt, rec.data)
	v.finishedAt = w.clock.Now()
	w.stateTime.With(rec.workflow, string(sd.name)).Record(v.finishedAt.Sub(v.startedAt))

	if err != nil {
		span.Fail(err)
		return w.handleStateFailure(ctx, v, err)
	}

	return w.recordOutcome(ctx, v, func(ctx context.Context, fresh visit) (turn, error) {
		return w.applyTransition(ctx, fresh, tr, cause{})
	})
}

// recordOutcome records what an attempt led to when the attempt no longer holds the run: an external
// state's, which ran without the lock, and any failed attempt's, whose transaction is rolled back.
// record gets the visit with a new transaction that holds the run's lock, and the run as it is now.
//
// Delivery is at least once, so another delivery may have run the same state meanwhile. v.rec is the
// run as the attempt began: when it has moved on since, or has ended, the state it was in is decided
// already, and this outcome is dropped, success and failure alike (contract section 7a, item 2).
func (w *Workflows) recordOutcome(ctx context.Context, v visit, record func(ctx context.Context, fresh visit) (turn, error)) (turn, error) {
	rec := v.rec
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), recordTimeout)
	defer cancel()
	tx, err := w.db.Pool().Begin(ctx)
	if err != nil {
		return turn{}, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	var locked bool
	if err := tx.QueryRow(ctx, lockRunSQL, rec.id).Scan(&locked); err != nil {
		return turn{}, err
	}
	if !locked {
		return turn{answer: retryIn(busyDelay)}, nil
	}
	fresh, err := readRun(ctx, tx, rec.id, rec.client)
	if err != nil {
		return turn{}, err
	}
	if fresh == nil {
		return turn{workflow: rec.workflow, state: rec.state, current: rec.currentState}, nil
	}
	if fresh.state.Terminal() || fresh.transitions != rec.transitions || fresh.currentState != rec.currentState {
		w.log.InfoContext(ctx, "workflow: the run moved on while this attempt ran; its outcome is dropped",
			slog.String("run", rec.id), slog.String("workflow", rec.workflow), slog.String("state", string(rec.currentState)))
		return turn{workflow: fresh.workflow, state: fresh.state, current: fresh.currentState}, nil
	}
	v.tx, v.rec = tx, fresh
	return record(ctx, v)
}

func (w *Workflows) execWaitState(ctx context.Context, v visit) (turn, error) {
	cx, tx, rec, sd := v.cx, v.tx, v.rec, v.sd
	startedAt := w.clock.Now()
	v.startedAt = startedAt
	ws, err := safelyWait(sd, v.meta, rec.data)
	if err != nil {
		w.log.ErrorContext(ctx, "workflow: the wait's function failed; the run ends", append([]any{
			slog.String("run", rec.id), slog.String("workflow", rec.workflow), slog.String("state", string(sd.name)),
		}, errlog.Args(err)...)...)
		return w.endRun(ctx, v, StateFailed, CodeDecodeFailed, "Failed to evaluate wait state.", "", startedAt)
	}
	if len(ws.branches) == 0 {
		return w.endRun(ctx, v, StateFailed, CodeUnknownState, "Wait state declared no signal branches.", "", startedAt)
	}
	// A timeout whose target the state did not declare (TimeoutTo, or TransitionsTo) would fail the
	// run only when the timer fires, which can be days later: fail it now, when the wait is entered.
	if ws.hasTimeout && !sd.allowsTarget(ws.timeoutTarget, true, false) {
		return w.endRun(ctx, v, StateFailed, CodeUndeclaredTransition,
			fmt.Sprintf("Wait state %q names the undeclared timeout target %q.", sd.name, ws.timeoutTarget), "", startedAt)
	}

	tokens := make([]string, 0, len(ws.branches))
	branchByToken := make(map[string]erasedWaitBranch, len(ws.branches))
	for _, b := range ws.branches {
		tokens = append(tokens, b.token)
		branchByToken[b.token] = b
	}

	if t, taken, err := w.takeSignal(ctx, v, ws, tokens, branchByToken); taken || err != nil {
		return t, err
	}

	if rec.state == StateWaiting && (!ws.hasTimeout || rec.wakeAt == nil) {
		// a repeated delivery to a run that waits already: nothing to do, and nothing to write
		return turn{workflow: rec.workflow, state: StateWaiting, current: rec.currentState}, nil
	}
	// No signal yet. If already WAITING and timeout has elapsed -> take timeout transition!
	if rec.state == StateWaiting {
		now := w.clock.Now()
		if !now.Before(*rec.wakeAt) {
			if err := endWait(ctx, tx, rec.id, tokens, ws.keepTokens, now); err != nil {
				return turn{}, err
			}
			w.waitTime.With(rec.workflow, string(sd.name)).Record(now.Sub(rec.updatedAt))
			nextData := rec.data
			if ws.timeoutData != nil {
				var derr error
				nextData, derr = safelyTimeoutData(sd, ws, rec.data)
				if derr != nil {
					w.log.ErrorContext(ctx, "workflow: the wait's timeout-data function failed; the run ends", append([]any{
						slog.String("run", rec.id), slog.String("workflow", rec.workflow), slog.String("state", string(sd.name)),
					}, errlog.Args(derr)...)...)
					return w.endRun(ctx, v, StateFailed, CodeDecodeFailed, "Failed to update data on wait timeout.", "", now)
				}
			}
			tr := erasedTransition{kind: transGoto, next: ws.timeoutTarget, dataJSON: nextData}
			v.finishedAt = now
			return w.applyTransition(ctx, v, tr, cause{timedOut: true})
		}
		// Still waiting before timeout (possibly a max-sleep-hop wake-up!).
		if rec.wakeAt.Sub(now) > maxDelay {
			nextSeq := rec.dispatchSeq + 1
			if _, err := tx.Exec(ctx, `UPDATE fw_workflow_runs SET dispatch_seq = $3, updated_at = $4 WHERE id = $1 AND client_id = $2`,
				rec.id, rec.client.String(), nextSeq, now); err != nil {
				return turn{}, err
			}
			job, err := w.wakeJob(rec.workflow, rec.id, nextSeq, w.hopTime(now, *rec.wakeAt))
			if err != nil {
				return turn{}, err
			}
			if err := w.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
				return turn{}, err
			}
			if err := tx.Commit(ctx); err != nil {
				return turn{}, err
			}
			return turn{workflow: rec.workflow, state: StateWaiting, current: rec.currentState}, nil
		}
		return turn{workflow: rec.workflow, state: StateWaiting, current: rec.currentState, answer: retryIn(rec.wakeAt.Sub(now))}, nil
	}

	// Entering WAITING for the first time: register/update fw_workflow_waits for every branch.
	now := w.clock.Now()
	var timeoutAt *time.Time
	if ws.hasTimeout {
		var ta time.Time
		if !ws.timeoutAt.IsZero() {
			ta = ws.timeoutAt
		} else {
			ta = now.Add(ws.timeoutAfter)
		}
		timeoutAt = &ta
	}

	for _, b := range ws.branches {
		tag, err := tx.Exec(ctx, upsertActiveWaitSQL,
			rec.client.String(), b.token, rec.id, string(sd.name), timeoutAt,
			nullableString(b.meta.AssigneeRole), nullableString(b.meta.AssigneePrincipal), nullableString(b.meta.Label), now,
		)
		if err != nil {
			return turn{}, err
		}
		if tag.RowsAffected() == 0 {
			return w.endRun(ctx, v, StateFailed, CodeTokenInUse, fmt.Sprintf("Wait token %q is owned by another active workflow.", b.token), "", now)
		}
	}

	// Look again. A Resume of a token the run claimed beforehand that committed since the first look
	// saw a run that was not waiting yet, so it wrote no wake-up. From here on the wait rows are
	// locked by this transaction: any later Resume waits for it and then sees a waiting run.
	if t, taken, err := w.takeSignal(ctx, v, ws, tokens, branchByToken); taken || err != nil {
		return t, err
	}

	nextSeq := rec.dispatchSeq
	if timeoutAt != nil {
		nextSeq++
	}
	if _, err := tx.Exec(ctx,
		`UPDATE fw_workflow_runs
		 SET state = 'WAITING', stage = $3, wake_at = $4, dispatch_seq = $5, state_attempts = 0, updated_at = $6
		 WHERE id = $1 AND client_id = $2`,
		rec.id, rec.client.String(), nullableString(sd.stage), timeoutAt, nextSeq, now,
	); err != nil {
		return turn{}, err
	}
	rec.state = StateWaiting
	rec.stage = sd.stage
	rec.wakeAt = timeoutAt
	rec.dispatchSeq = nextSeq

	// Record WAIT entry in transitions waterfall.
	nextTransSeq := rec.transitions + 1
	if _, err := tx.Exec(ctx, insertTransitionSQL,
		rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
		"WAIT", nil, nullableString(tokens[0]), 1, nil, nil, nil, nil, startedAt, now, now.Sub(startedAt).Milliseconds(),
	); err != nil {
		return turn{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE fw_workflow_runs SET transitions = $3 WHERE id = $1 AND client_id = $2`,
		rec.id, rec.client.String(), nextTransSeq); err != nil {
		return turn{}, err
	}
	rec.transitions = nextTransSeq

	if timeoutAt != nil {
		job, err := w.wakeJob(rec.workflow, rec.id, nextSeq, w.hopTime(now, *timeoutAt))
		if err != nil {
			return turn{}, err
		}
		if err := w.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
			return turn{}, err
		}
	}
	if err := w.pushChanged(ctx, cx, tx, rec, now, true); err != nil {
		return turn{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return turn{}, err
	}
	w.transitions.With(rec.workflow, string(sd.name), "wait").Inc()
	return turn{workflow: rec.workflow, state: StateWaiting, current: rec.currentState, changed: true}, nil
}

// takeSignal takes the oldest signal stored for one of the wait's tokens, if there is one: it
// consumes it, ends the wait and runs the signal's handler, all in tx. taken is false when no signal
// is stored.
func (w *Workflows) takeSignal(ctx context.Context, v visit, ws erasedWaitSpec, tokens []string, branchByToken map[string]erasedWaitBranch) (t turn, taken bool, err error) {
	tx, rec, sd := v.tx, v.rec, v.sd
	var sigToken, resumedBy, resumeTP string
	var sigSeq int64
	var sigPayload []byte
	err = tx.QueryRow(ctx, selectNextUnconsumedResumeSQL, rec.id, tokens).Scan(&sigToken, &sigSeq, &sigPayload, &resumedBy, &resumeTP)
	if errors.Is(err, pgx.ErrNoRows) {
		return turn{}, false, nil
	}
	if err != nil {
		return turn{}, false, err
	}
	now := w.clock.Now()
	if _, err := tx.Exec(ctx, markResumeConsumedSQL, rec.id, sigToken, sigSeq, now); err != nil {
		return turn{}, true, err
	}
	if err := endWait(ctx, tx, rec.id, tokens, ws.keepTokens, now); err != nil {
		return turn{}, true, err
	}
	if rec.state == StateWaiting {
		w.waitTime.With(rec.workflow, string(sd.name)).Record(now.Sub(rec.updatedAt))
	}
	if resumeTP != "" {
		trace.SpanFromContext(ctx).SetAttr(trace.String("fw.workflow.resume_traceparent", resumeTP))
	}
	tr, herr := safelySignal(ctx, v.cx, tx, sd, branchByToken[sigToken], v.meta, sigToken, resumedBy, rec.data, jsontext.Value(sigPayload))
	v.finishedAt = w.clock.Now()
	if herr != nil {
		_ = tx.Rollback(context.WithoutCancel(ctx))
		t, err = w.handleStateFailure(ctx, v, herr)
		return t, true, err
	}
	t, err = w.applyTransition(ctx, v, tr, cause{token: sigToken, actor: resumedBy})
	return t, true, err
}

// endWait ends a wait in tx: a signal was taken or its timeout fired. By default its tokens are
// released (their fw_workflow_waits rows deleted) and every other unconsumed signal stored for them
// is discarded (consumed without a handler), so it can never answer a later wait. A wait declared
// with [WaitSpec.KeepTokens] keeps its tokens and their stored signals with the run (waiting =
// FALSE) until the run ends.
//
// The delete and the discard are two statements on purpose: the delete waits for a concurrent
// Resume holding the token's row, and the discard, under a fresh snapshot, then sees its signal.
func endWait(ctx context.Context, tx pgx.Tx, runID string, tokens []string, keep bool, now time.Time) error {
	if keep {
		_, err := tx.Exec(ctx, clearWaitingStateSQL, runID)
		return err
	}
	rows, err := tx.Query(ctx, releaseWaitRowsSQL, runID, tokens)
	if err != nil {
		return err
	}
	released, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	if len(released) == 0 {
		return nil
	}
	_, err = tx.Exec(ctx, discardResumesSQL, runID, released, now)
	return err
}

// applyTransition writes what a state's handler returned: the end of the run, or its next state.
func (w *Workflows) applyTransition(ctx context.Context, v visit, tr erasedTransition, by cause) (turn, error) {
	cx, tx, rec, sd, startedAt, finishedAt := v.cx, v.tx, v.rec, v.sd, v.startedAt, v.finishedAt
	if len(tr.dataJSON) > w.maxPayload || len(tr.outputJSON) > w.maxPayload {
		return w.endRun(ctx, v, StateFailed, CodePayloadTooLarge, "Workflow state data or output exceeded workflow.max-payload-bytes.", "", finishedAt)
	}

	// Update any attributes attached to the transition.
	for k, v := range tr.attrs {
		if attrNamePat.MatchString(k) && len(v) <= 255 {
			if _, err := tx.Exec(ctx, upsertAttrSQL, rec.id, k, rec.client.String(), v, finishedAt); err != nil {
				return turn{}, err
			}
		}
	}
	// Emit any domain events attached to the transition in the same transaction.
	if len(tr.events) > 0 {
		if err := w.outbox.WriteEvents(ctx, dbtx.New(tx), cx, tr.events); err != nil {
			return turn{}, err
		}
	}

	nextTransSeq := rec.transitions + 1
	switch tr.kind {
	case transComplete:
		if !sd.terminal {
			return w.endRun(ctx, v, StateFailed, CodeUndeclaredTransition, fmt.Sprintf("State %q returned Complete but is not marked Terminal().", sd.name), "", finishedAt)
		}
		rec.data = tr.dataJSON
		rec.output = tr.outputJSON
		if _, err := tx.Exec(ctx, insertTransitionSQL,
			rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
			"COMPLETED", nil, nullableString(by.token), rec.stateAttempts+1, nil, nil, nil, nullableString(by.actor),
			startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
		); err != nil {
			return turn{}, err
		}
		rec.transitions = nextTransSeq
		w.transitions.With(rec.workflow, string(sd.name), "completed").Inc()
		return w.endRun(ctx, v, StateCompleted, "", "", by.actor, finishedAt)

	case transFail:
		rec.data = tr.dataJSON
		if _, err := tx.Exec(ctx, insertTransitionSQL,
			rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
			"FAILED", nil, nullableString(by.token), rec.stateAttempts+1, nullableString(tr.errorCode), nullableString(tr.errorMsg), nil, nullableString(by.actor),
			startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
		); err != nil {
			return turn{}, err
		}
		rec.transitions = nextTransSeq
		w.transitions.With(rec.workflow, string(sd.name), "failed").Inc()
		return w.endRun(ctx, v, StateFailed, tr.errorCode, tr.errorMsg, by.actor, finishedAt)

	case transGoto, transSleep:
		if !sd.allowsTarget(tr.next, by.timedOut, false) {
			return w.endRun(ctx, v, StateFailed, CodeUndeclaredTransition,
				fmt.Sprintf("State %q attempted undeclared transition to %q.", sd.name, tr.next), "", finishedAt)
		}
		nextSD := v.def.states[tr.next]
		if nextSD == nil {
			return w.endRun(ctx, v, StateFailed, CodeUnknownState,
				fmt.Sprintf("Target state %q is not defined.", tr.next), "", finishedAt)
		}
		outcome := "GOTO"
		switch {
		case tr.kind == transSleep:
			outcome = "SLEEP"
		case by.timedOut:
			outcome = "TIMED_OUT"
		case by.token != "":
			outcome = "RESUMED"
		}
		if _, err := tx.Exec(ctx, insertTransitionSQL,
			rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
			outcome, string(tr.next), nullableString(by.token), rec.stateAttempts+1, nil, nil, nil, nullableString(by.actor),
			startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
		); err != nil {
			return turn{}, err
		}

		nextRunState := StateRunning
		var wakeAt *time.Time
		if tr.kind == transSleep {
			nextRunState = StateSleeping
			var wt time.Time
			if !tr.sleepUntil.IsZero() {
				wt = tr.sleepUntil
			} else {
				wt = finishedAt.Add(tr.sleepFor)
			}
			wakeAt = &wt
		}

		nextSeq := rec.dispatchSeq
		handOver := tr.kind == transSleep || (w.budget == 0 || finishedAt.Sub(v.began) >= w.budget)
		if handOver {
			nextSeq++
		}

		if _, err := tx.Exec(ctx,
			`UPDATE fw_workflow_runs
			 SET state = $3, current_state = $4, stage = $5, data = $6,
			     transitions = $7, state_attempts = 0, wake_at = $8, dispatch_seq = $9,
			     error_code = NULL, error_step = NULL, error_message = NULL, updated_at = $10
			 WHERE id = $1 AND client_id = $2`,
			rec.id, rec.client.String(), string(nextRunState), string(tr.next), nullableString(nextSD.stage),
			nullableJSON(tr.dataJSON), nextTransSeq, wakeAt, nextSeq, finishedAt,
		); err != nil {
			return turn{}, err
		}

		rec.state = nextRunState
		rec.currentState = tr.next
		rec.stage = nextSD.stage
		rec.data = tr.dataJSON
		rec.transitions = nextTransSeq
		rec.stateAttempts = 0
		rec.wakeAt = wakeAt
		rec.dispatchSeq = nextSeq

		if handOver {
			var scheduled time.Time
			if wakeAt != nil {
				scheduled = w.hopTime(finishedAt, *wakeAt)
			}
			job, err := w.wakeJob(rec.workflow, rec.id, nextSeq, scheduled)
			if err != nil {
				return turn{}, err
			}
			if err := w.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
				return turn{}, err
			}
		}
		if err := w.pushChanged(ctx, cx, tx, rec, finishedAt, tr.kind == transSleep); err != nil {
			return turn{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return turn{}, err
		}
		w.transitions.With(rec.workflow, string(sd.name), "succeeded").Inc()
		return turn{again: !handOver, workflow: rec.workflow, state: nextRunState, current: tr.next, changed: true}, nil
	}
	return turn{}, errors.New("workflow: unreachable transition kind")
}

func (w *Workflows) handleStateFailure(ctx context.Context, v visit, stateErr error) (turn, error) {
	return w.recordOutcome(ctx, v, func(ctx context.Context, fresh visit) (turn, error) {
		return w.recordFailure(ctx, fresh, stateErr)
	})
}

// recordFailure records a failed attempt of the state the run is in: another attempt after its
// backoff, the state's compensation state, or the end of the run.
func (w *Workflows) recordFailure(ctx context.Context, v visit, stateErr error) (turn, error) {
	cx, tx, rec, sd, startedAt, finishedAt := v.cx, v.tx, v.rec, v.sd, v.startedAt, v.finishedAt
	var fErr *fatalError
	isFatal := errors.As(stateErr, &fErr) && fErr != nil
	var raErr *retryAfterError
	hasRetryAfter := errors.As(stateErr, &raErr) && raErr != nil

	attempts := rec.stateAttempts + 1
	errCode := CodeStepFailed
	if isFatal && fErr != nil && fErr.code != "" {
		errCode = fErr.code
	}

	w.log.WarnContext(ctx, "workflow: state attempt failed",
		append([]any{
			slog.String("run", rec.id),
			slog.String("workflow", rec.workflow),
			slog.String("state", string(sd.name)),
			slog.Int("attempt", attempts),
			slog.Int("max_attempts", sd.maxAttempts),
			slog.Bool("fatal", isFatal),
		}, errlog.Args(stateErr)...)...)

	// Retry while attempts remain and error is not fatal.
	if !isFatal && attempts < sd.maxAttempts {
		delay := sd.backoffFor(attempts)
		if hasRetryAfter && raErr != nil && raErr.delay > 0 {
			delay = raErr.delay
		}
		wakeAt := finishedAt.Add(delay)
		nextSeq := rec.dispatchSeq + 1
		nextTransSeq := rec.transitions + 1
		if _, err := tx.Exec(ctx, insertTransitionSQL,
			rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
			"RETRY", nil, nil, attempts, errCode, nil, nil, nil,
			startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
		); err != nil {
			return turn{}, err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE fw_workflow_runs
			 SET state = 'RETRYING', state_attempts = $3, transitions = $4, wake_at = $5, dispatch_seq = $6, updated_at = $7
			 WHERE id = $1 AND client_id = $2`,
			rec.id, rec.client.String(), attempts, nextTransSeq, wakeAt, nextSeq, finishedAt,
		); err != nil {
			return turn{}, err
		}
		job, err := w.wakeJob(rec.workflow, rec.id, nextSeq, w.hopTime(finishedAt, wakeAt))
		if err != nil {
			return turn{}, err
		}
		if err := w.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
			return turn{}, err
		}
		rec.state = StateRetrying
		rec.stateAttempts = attempts
		rec.transitions = nextTransSeq
		rec.wakeAt = &wakeAt
		if err := w.pushChanged(ctx, cx, tx, rec, finishedAt, true); err != nil {
			return turn{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return turn{}, err
		}
		w.transitions.With(rec.workflow, string(sd.name), "retry").Inc()
		return turn{workflow: rec.workflow, state: StateRetrying, current: rec.currentState, changed: true}, nil
	}

	// Permanent failure: transition to OnPermanentFailure compensation state if declared!
	if sd.errorTarget != "" {
		compSD := v.def.states[sd.errorTarget]
		if compSD != nil {
			nextTransSeq := rec.transitions + 1
			nextSeq := rec.dispatchSeq + 1
			if _, err := tx.Exec(ctx, insertTransitionSQL,
				rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
				"FAILED", string(sd.errorTarget), nil, attempts, errCode, "State failed permanently; entering compensation state.", nil, nil,
				startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
			); err != nil {
				return turn{}, err
			}
			if _, err := tx.Exec(ctx,
				`UPDATE fw_workflow_runs
				 SET state = 'RUNNING', current_state = $3, stage = $4, transitions = $5,
				     state_attempts = 0, wake_at = NULL, dispatch_seq = $6,
				     error_code = $7, error_step = $8, error_message = $9, updated_at = $10
				 WHERE id = $1 AND client_id = $2`,
				rec.id, rec.client.String(), string(sd.errorTarget), nullableString(compSD.stage),
				nextTransSeq, nextSeq, errCode, string(sd.name), "State failed permanently.", finishedAt,
			); err != nil {
				return turn{}, err
			}
			job, err := w.wakeJob(rec.workflow, rec.id, nextSeq, time.Time{})
			if err != nil {
				return turn{}, err
			}
			if err := w.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
				return turn{}, err
			}
			rec.state = StateRunning
			rec.currentState = sd.errorTarget
			rec.stage = compSD.stage
			rec.transitions = nextTransSeq
			if err := w.pushChanged(ctx, cx, tx, rec, finishedAt, true); err != nil {
				return turn{}, err
			}
			if err := tx.Commit(ctx); err != nil {
				return turn{}, err
			}
			w.transitions.With(rec.workflow, string(sd.name), "failed").Inc()
			return turn{workflow: rec.workflow, state: StateRunning, current: sd.errorTarget, changed: true}, nil
		}
	}

	// No compensation state: mark run FAILED (recoverable via operator Retry). A non-retryable
	// error is told from retries that ran out.
	failMsg := "State failed after exhausting retries."
	if isFatal {
		failMsg = "State failed permanently."
	}
	nextTransSeq := rec.transitions + 1
	if _, err := tx.Exec(ctx, insertTransitionSQL,
		rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
		"FAILED", nil, nil, attempts, errCode, failMsg, nil, nil,
		startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
	); err != nil {
		return turn{}, err
	}
	rec.transitions = nextTransSeq
	rec.stateAttempts = attempts
	w.transitions.With(rec.workflow, string(sd.name), "failed").Inc()
	return w.endRun(ctx, v, StateFailed, errCode, failMsg, "", finishedAt)
}

func (w *Workflows) endRun(ctx context.Context, v visit, terminal RunState, errCode, errMsg, actor string, now time.Time) (turn, error) {
	cx, tx, rec := v.cx, v.tx, v.rec
	// The engine's own endings leave a SYSTEM row in the ledger, written in this transaction: a
	// cancel (its reason is only in cancel_reason, never in error_message) and a run past its
	// deadline or its maximum number of transitions (no state's own execution failed, so no
	// error_step).
	systemEnding := terminal == StateCancelled || errCode == CodeTimedOut || errCode == CodeMaxTransitions
	if systemEnding {
		outcome, rowCode, rowMsg, rowActor := "FAILED", errCode, errMsg, ""
		if terminal == StateCancelled {
			outcome, rowCode, rowMsg, rowActor = "CANCELLED", "", "", actor
			errMsg = ""
		}
		nextSeq := rec.transitions + 1
		if _, err := tx.Exec(ctx, insertTransitionSQL,
			rec.id, nextSeq, rec.client.String(), string(rec.currentState), "SYSTEM",
			outcome, nil, nil, 1, nullableString(rowCode), nullableString(rowMsg), nil, nullableString(rowActor),
			now, now, int64(0),
		); err != nil {
			return turn{}, err
		}
		rec.transitions = nextSeq
	}

	var purgedAt *time.Time
	inputJSON := rec.input
	dataJSON := rec.data
	outputJSON := rec.output
	if rec.purgeWhenFinished {
		purgedAt = &now
		inputJSON = nil
		dataJSON = nil
		outputJSON = nil
	}

	var errStep *string
	if terminal == StateFailed && !systemEnding {
		s := string(rec.currentState)
		errStep = &s
	}

	if _, err := tx.Exec(ctx,
		`UPDATE fw_workflow_runs
		 SET state = $3, transitions = $4, state_attempts = $5, wake_at = NULL,
		     finished_at = $6, updated_at = $6, purged_at = $7,
		     input = $8, data = $9, output = $10,
		     error_code = $11, error_step = $12, error_message = $13
		 WHERE id = $1 AND client_id = $2`,
		rec.id, rec.client.String(), string(terminal), rec.transitions, rec.stateAttempts,
		now, purgedAt, nullableJSON(inputJSON), nullableJSON(dataJSON), nullableJSON(outputJSON),
		nullableString(errCode), errStep, nullableString(errMsg),
	); err != nil {
		return turn{}, err
	}

	// Clean up active-only tables atomically so unique keys and wait tokens are released immediately.
	if _, err := tx.Exec(ctx, deleteUniqueKeysByRunSQL, rec.id); err != nil {
		return turn{}, err
	}
	if _, err := tx.Exec(ctx, deleteWaitsByRunSQL, rec.id); err != nil {
		return turn{}, err
	}
	if rec.purgeWhenFinished {
		if _, err := tx.Exec(ctx, purgeResumesSQL, rec.id); err != nil {
			return turn{}, err
		}
		if _, err := tx.Exec(ctx, purgeTransitionsSQL, rec.id); err != nil {
			return turn{}, err
		}
	}

	rec.state = terminal
	rec.finishedAt = &now
	if err := w.emitEnded(ctx, cx, tx, rec, errCode, now); err != nil {
		return turn{}, err
	}
	if err := w.pushChanged(ctx, cx, tx, rec, now, true); err != nil {
		return turn{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return turn{}, err
	}

	w.finished.With(rec.workflow, string(terminal)).Inc()
	w.log.InfoContext(ctx, "workflow finished",
		slog.String("run", rec.id),
		slog.String("workflow", rec.workflow),
		slog.String("state", string(terminal)),
		slog.String("current_state", string(rec.currentState)),
		slog.Int("transitions", rec.transitions),
		slog.String("error_code", errCode),
		slog.Int64("took_ms", now.Sub(rec.createdAt).Milliseconds()),
	)
	return turn{workflow: rec.workflow, state: terminal, current: rec.currentState, changed: true}, nil
}

var (
	errStepTimeout = errors.New("the attempt passed the state's step timeout")
	errTxAborted   = errors.New("a statement of the handler failed and aborted its transaction, but the handler returned no error")
	errNoReturn    = errors.New("the handler ended its goroutine without returning")
)

// callExternal runs one attempt of an external state, for no longer than its step timeout. The
// handler's context ends at the step timeout, or before it with the delivery's own. An attempt that
// passes the step timeout has failed whatever its handler does then: one that ignores its context is
// left behind, and what it returns later is dropped.
func callExternal(ctx context.Context, cx fw.Context, sd *stateDef, meta RunMeta, attempt int, rawData jsontext.Value) (erasedTransition, error) {
	callCtx, cancel := context.WithTimeoutCause(ctx, sd.stepTimeout, errStepTimeout)
	defer cancel()
	type result struct {
		tr  erasedTransition
		err error
	}
	done := make(chan result, 1)
	go func() {
		out := result{err: errNoReturn}
		defer func() { done <- out }()
		out.tr, out.err = safelyExt(callCtx, cx, sd, meta, attempt, sd.maxAttempts, rawData)
	}()

	// not callCtx.Done: when the delivery is cancelled, a handler that is finishing still has the rest
	// of its time
	limit := time.NewTimer(sd.stepTimeout)
	defer limit.Stop()
	select {
	case out := <-done:
		if !timedOut(callCtx) {
			return out.tr, out.err
		}
		if out.err == nil {
			return erasedTransition{}, errStepTimeout
		}
		// its text only: a Fatal or a RetryAfter made of a call that was cut off says nothing about
		// the next attempt
		return erasedTransition{}, fmt.Errorf("%w: %s", errStepTimeout, out.err.Error())
	case <-limit.C:
		return erasedTransition{}, errStepTimeout
	}
}

func timedOut(callCtx context.Context) bool { return errors.Is(context.Cause(callCtx), errStepTimeout) }

// A panic in application code never leaves the engine (contract section 7a, item 4): each function
// below turns one into an error that keeps the panic's stack for the log line.

func safelyTx(ctx context.Context, cx fw.Context, tx pgx.Tx, sd *stateDef, meta RunMeta, rawData jsontext.Value) (out erasedTransition, err error) {
	defer recovered(sd, "", &err)
	out, err = sd.runTx(ctx, cx, dbtx.New(tx), meta, rawData)
	return out, handlerError(tx, err)
}

func safelySignal(ctx context.Context, cx fw.Context, tx pgx.Tx, sd *stateDef, br erasedWaitBranch, meta RunMeta, token, resumedBy string, rawData, rawPayload jsontext.Value) (out erasedTransition, err error) {
	defer recovered(sd, " signal handler", &err)
	out, err = br.handler(ctx, cx, dbtx.New(tx), meta, token, resumedBy, rawData, rawPayload)
	return out, handlerError(tx, err)
}

func safelyExt(ctx context.Context, cx fw.Context, sd *stateDef, meta RunMeta, attempt, maxAttempts int, rawData jsontext.Value) (out erasedTransition, err error) {
	defer recovered(sd, "", &err)
	return sd.runExt(ctx, cx, meta, attempt, maxAttempts, rawData)
}

func safelyWait(sd *stateDef, meta RunMeta, rawData jsontext.Value) (out erasedWaitSpec, err error) {
	defer recovered(sd, " wait function", &err)
	return sd.runWait(meta, rawData)
}

func safelyTimeoutData(sd *stateDef, ws erasedWaitSpec, rawData jsontext.Value) (out jsontext.Value, err error) {
	defer recovered(sd, " timeout-data function", &err)
	return ws.timeoutData(rawData)
}

// recovered is deferred itself, so that its recover sees the panic.
func recovered(sd *stateDef, what string, err *error) {
	if p := recover(); p != nil {
		*err = fmt.Errorf("workflow state %q%s %w", sd.name, what, errlog.Recovered(p))
	}
}

// handlerError is err, or errTxAborted when the handler swallowed the error of a statement: the
// transition cannot be written in its transaction any more, so the attempt has failed.
func handlerError(tx pgx.Tx, err error) error {
	if err == nil && tx.Conn().PgConn().TxStatus() == 'E' {
		return errTxAborted
	}
	return err
}

func oneRow(tag interface{ RowsAffected() int64 }, err error) error {
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return fmt.Errorf("workflow: expected 1 row updated, got %d", tag.RowsAffected())
	}
	return nil
}
