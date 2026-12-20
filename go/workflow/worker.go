package workflow

import (
	"context"
	"encoding/json/jsontext"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/database"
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

type turn struct {
	again    bool
	answer   Disposition
	workflow string
	state    RunState
	current  StateName
	changed  bool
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
		return w.endRun(ctx, cx, tx, rec, StateFailed, CodeTimedOut, "Workflow exceeded its overall deadline.", "", now)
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
		return w.endRun(ctx, cx, tx, rec, StateCancelled, "", rec.cancelReason, rec.cancelBy, now)
	}
	// Overall run deadline check.
	if rec.deadlineAt != nil && !now.Before(*rec.deadlineAt) {
		return w.endRun(ctx, cx, tx, rec, StateFailed, CodeTimedOut, "Workflow exceeded its overall deadline.", "", now)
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
		return w.endRun(ctx, cx, tx, rec, StateFailed, CodeMaxTransitions, "Workflow exceeded its maximum number of transitions.", "", now)
	}

	sd := def.states[rec.currentState]
	if sd == nil {
		return w.endRun(ctx, cx, tx, rec, StateFailed, CodeUnknownState, fmt.Sprintf("State %q is not defined.", rec.currentState), "", now)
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

	switch sd.kind {
	case StateKindTx:
		return w.execTxState(ctx, cx, tx, rec, def, sd, meta, began)
	case StateKindWait:
		return w.execWaitState(ctx, cx, tx, rec, def, sd, meta, began)
	case StateKindExternal:
		// External state runs OUTSIDE any DB transaction! Release this read tx first.
		attempt := rec.stateAttempts + 1
		snapshot := *rec
		_ = tx.Rollback(context.WithoutCancel(ctx))
		return w.execExternalState(ctx, cx, &snapshot, def, sd, meta, attempt, began)
	default:
		return w.endRun(ctx, cx, tx, rec, StateFailed, CodeUnknownState, "Unsupported state kind.", "", now)
	}
}

func (w *Workflows) execTxState(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *runRecord, def *workflowDef, sd *stateDef, meta RunMeta, began time.Time) (turn, error) {
	stepCtx, span := trace.Start(ctx, "workflow.state "+string(sd.name),
		trace.String("fw.workflow.state_kind", string(sd.kind)),
		trace.Int("fw.workflow.attempt", int64(rec.stateAttempts+1)),
	)
	defer span.End()

	startedAt := w.clock.Now()
	tr, err := safelyTx(stepCtx, cx, dbtx.New(tx), sd, meta, rec.data)
	finishedAt := w.clock.Now()
	w.stateTime.With(rec.workflow, string(sd.name)).Record(finishedAt.Sub(startedAt))

	if err != nil {
		span.Fail(err)
		_ = tx.Rollback(context.WithoutCancel(ctx))
		return w.handleStateFailure(ctx, cx, rec, def, sd, err, startedAt, finishedAt)
	}
	return w.applyTransition(ctx, cx, tx, rec, def, sd, tr, "", "", startedAt, finishedAt, began)
}

func (w *Workflows) execExternalState(ctx context.Context, cx fw.Context, rec *runRecord, def *workflowDef, sd *stateDef, meta RunMeta, attempt int, began time.Time) (turn, error) {
	stepCtx, span := trace.Start(ctx, "workflow.state "+string(sd.name),
		trace.String("fw.workflow.state_kind", string(sd.kind)),
		trace.Int("fw.workflow.attempt", int64(attempt)),
	)
	defer span.End()

	callCtx, cancel := context.WithTimeout(stepCtx, sd.stepTimeout)
	defer cancel()

	startedAt := w.clock.Now()
	tr, err := safelyExt(callCtx, cx, sd, meta, attempt, sd.maxAttempts, rec.data)
	finishedAt := w.clock.Now()
	w.stateTime.With(rec.workflow, string(sd.name)).Record(finishedAt.Sub(startedAt))

	if err != nil {
		span.Fail(err)
		return w.handleStateFailure(ctx, cx, rec, def, sd, err, startedAt, finishedAt)
	}

	// Re-acquire advisory lock & verify record hasn't moved before committing the external outcome.
	commitCtx, cancelCommit := context.WithTimeout(context.WithoutCancel(ctx), recordTimeout)
	defer cancelCommit()
	tx, err := w.db.Pool().Begin(commitCtx)
	if err != nil {
		return turn{}, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(commitCtx)) }()

	var locked bool
	if err := tx.QueryRow(commitCtx, lockRunSQL, rec.id).Scan(&locked); err != nil {
		return turn{}, err
	}
	if !locked {
		return turn{answer: retryIn(busyDelay)}, nil
	}
	fresh, err := readRun(commitCtx, tx, rec.id, rec.client)
	if err != nil || fresh == nil || fresh.state.Terminal() || fresh.transitions != rec.transitions || fresh.currentState != rec.currentState {
		return turn{workflow: rec.workflow, state: rec.state, current: rec.currentState}, err
	}
	return w.applyTransition(commitCtx, cx, tx, fresh, def, sd, tr, "", "", startedAt, finishedAt, began)
}

func (w *Workflows) execWaitState(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *runRecord, def *workflowDef, sd *stateDef, meta RunMeta, began time.Time) (turn, error) {
	startedAt := w.clock.Now()
	ws, err := sd.runWait(meta, rec.data)
	if err != nil {
		return w.endRun(ctx, cx, tx, rec, StateFailed, CodeDecodeFailed, "Failed to evaluate wait state.", "", startedAt)
	}
	if len(ws.branches) == 0 {
		return w.endRun(ctx, cx, tx, rec, StateFailed, CodeUnknownState, "Wait state declared no signal branches.", "", startedAt)
	}
	// A timeout whose target the state did not declare (TimeoutTo, or TransitionsTo) would fail the
	// run only when the timer fires, which can be days later: fail it now, when the wait is entered.
	if ws.hasTimeout && !sd.allowsTarget(ws.timeoutTarget, true, false) {
		return w.endRun(ctx, cx, tx, rec, StateFailed, CodeUndeclaredTransition,
			fmt.Sprintf("Wait state %q names the undeclared timeout target %q.", sd.name, ws.timeoutTarget), "", startedAt)
	}

	tokens := make([]string, 0, len(ws.branches))
	branchByToken := make(map[string]erasedWaitBranch, len(ws.branches))
	for _, b := range ws.branches {
		tokens = append(tokens, b.token)
		branchByToken[b.token] = b
	}

	// Check for an already buffered (or just-arrived) unconsumed resume on any of the branches!
	var sigToken, resumedBy, resumeTP string
	var sigSeq int64
	var sigPayload []byte
	err = tx.QueryRow(ctx, selectNextUnconsumedResumeSQL, rec.id, tokens).Scan(&sigToken, &sigSeq, &sigPayload, &resumedBy, &resumeTP)
	if err == nil {
		// Signal ready! Consume it, end the wait (release or keep its tokens), and run its handler in
		// this tx!
		now := w.clock.Now()
		if _, err := tx.Exec(ctx, markResumeConsumedSQL, rec.id, sigToken, sigSeq, now); err != nil {
			return turn{}, err
		}
		if err := endWait(ctx, tx, rec.id, tokens, ws.keepTokens, now); err != nil {
			return turn{}, err
		}
		if rec.state == StateWaiting {
			w.waitTime.With(rec.workflow, string(sd.name)).Record(now.Sub(rec.updatedAt))
		}
		if resumeTP != "" {
			trace.SpanFromContext(ctx).SetAttr(trace.String("fw.workflow.resume_traceparent", resumeTP))
		}
		br := branchByToken[sigToken]
		tr, herr := br.handler(ctx, cx, dbtx.New(tx), meta, sigToken, resumedBy, rec.data, jsontext.Value(sigPayload))
		finishedAt := w.clock.Now()
		if herr != nil {
			_ = tx.Rollback(context.WithoutCancel(ctx))
			return w.handleStateFailure(ctx, cx, rec, def, sd, herr, startedAt, finishedAt)
		}
		return w.applyTransition(ctx, cx, tx, rec, def, sd, tr, sigToken, resumedBy, startedAt, finishedAt, began)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return turn{}, err
	}

	// No signal yet. If already WAITING and timeout has elapsed -> take timeout transition!
	if rec.state == StateWaiting && ws.hasTimeout && rec.wakeAt != nil {
		now := w.clock.Now()
		if !now.Before(*rec.wakeAt) {
			if err := endWait(ctx, tx, rec.id, tokens, ws.keepTokens, now); err != nil {
				return turn{}, err
			}
			w.waitTime.With(rec.workflow, string(sd.name)).Record(now.Sub(rec.updatedAt))
			nextData := rec.data
			if ws.timeoutData != nil {
				var derr error
				nextData, derr = ws.timeoutData(rec.data)
				if derr != nil {
					return w.endRun(ctx, cx, tx, rec, StateFailed, CodeDecodeFailed, "Failed to update data on wait timeout.", "", now)
				}
			}
			tr := erasedTransition{kind: transGoto, next: ws.timeoutTarget, dataJSON: nextData}
			return w.applyTransitionWithFlags(ctx, cx, tx, rec, def, sd, tr, "", "", "TIMED_OUT", true, false, startedAt, now, began)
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
			return w.endRun(ctx, cx, tx, rec, StateFailed, CodeTokenInUse, fmt.Sprintf("Wait token %q is owned by another active workflow.", b.token), "", now)
		}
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

func (w *Workflows) applyTransition(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *runRecord, def *workflowDef, sd *stateDef, tr erasedTransition, sigToken, actor string, startedAt, finishedAt, began time.Time) (turn, error) {
	outcome := "GOTO"
	switch tr.kind {
	case transGoto:
		if sigToken != "" {
			outcome = "RESUMED"
		}
	case transSleep:
		outcome = "SLEEP"
	case transComplete:
		outcome = "COMPLETED"
	case transFail:
		outcome = "FAILED"
	}
	return w.applyTransitionWithFlags(ctx, cx, tx, rec, def, sd, tr, sigToken, actor, outcome, false, false, startedAt, finishedAt, began)
}

func (w *Workflows) applyTransitionWithFlags(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *runRecord, def *workflowDef, sd *stateDef, tr erasedTransition, sigToken, actor, outcome string, isTimeout, isError bool, startedAt, finishedAt, began time.Time) (turn, error) {
	if len(tr.dataJSON) > w.maxPayload || len(tr.outputJSON) > w.maxPayload {
		return w.endRun(ctx, cx, tx, rec, StateFailed, CodePayloadTooLarge, "Workflow state data or output exceeded workflow.max-payload-bytes.", "", finishedAt)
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
			return w.endRun(ctx, cx, tx, rec, StateFailed, CodeUndeclaredTransition, fmt.Sprintf("State %q returned Complete but is not marked Terminal().", sd.name), "", finishedAt)
		}
		rec.data = tr.dataJSON
		rec.output = tr.outputJSON
		if _, err := tx.Exec(ctx, insertTransitionSQL,
			rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
			"COMPLETED", nil, nullableString(sigToken), rec.stateAttempts+1, nil, nil, nil, nullableString(actor),
			startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
		); err != nil {
			return turn{}, err
		}
		rec.transitions = nextTransSeq
		w.transitions.With(rec.workflow, string(sd.name), "completed").Inc()
		return w.endRun(ctx, cx, tx, rec, StateCompleted, "", "", actor, finishedAt)

	case transFail:
		rec.data = tr.dataJSON
		if _, err := tx.Exec(ctx, insertTransitionSQL,
			rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
			"FAILED", nil, nullableString(sigToken), rec.stateAttempts+1, nullableString(tr.errorCode), nullableString(tr.errorMsg), nil, nullableString(actor),
			startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
		); err != nil {
			return turn{}, err
		}
		rec.transitions = nextTransSeq
		w.transitions.With(rec.workflow, string(sd.name), "failed").Inc()
		return w.endRun(ctx, cx, tx, rec, StateFailed, tr.errorCode, tr.errorMsg, actor, finishedAt)

	case transGoto, transSleep:
		if !sd.allowsTarget(tr.next, isTimeout, isError) {
			return w.endRun(ctx, cx, tx, rec, StateFailed, CodeUndeclaredTransition,
				fmt.Sprintf("State %q attempted undeclared transition to %q.", sd.name, tr.next), "", finishedAt)
		}
		nextSD := def.states[tr.next]
		if nextSD == nil {
			return w.endRun(ctx, cx, tx, rec, StateFailed, CodeUnknownState,
				fmt.Sprintf("Target state %q is not defined.", tr.next), "", finishedAt)
		}
		if _, err := tx.Exec(ctx, insertTransitionSQL,
			rec.id, nextTransSeq, rec.client.String(), string(sd.name), string(sd.kind),
			outcome, string(tr.next), nullableString(sigToken), rec.stateAttempts+1, nil, nil, nil, nullableString(actor),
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
		handOver := tr.kind == transSleep || (w.budget == 0 || finishedAt.Sub(began) >= w.budget)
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

func (w *Workflows) handleStateFailure(ctx context.Context, cx fw.Context, rec *runRecord, def *workflowDef, sd *stateDef, stateErr error, startedAt, finishedAt time.Time) (turn, error) {
	recCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), recordTimeout)
	defer cancel()

	tx, err := w.db.Pool().Begin(recCtx)
	if err != nil {
		return turn{}, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(recCtx)) }()

	var locked bool
	if err := tx.QueryRow(recCtx, lockRunSQL, rec.id).Scan(&locked); err != nil {
		return turn{}, err
	}
	if !locked {
		return turn{answer: retryIn(busyDelay)}, nil
	}
	fresh, err := readRun(recCtx, tx, rec.id, rec.client)
	if err != nil || fresh == nil || fresh.state.Terminal() {
		return turn{workflow: rec.workflow, state: rec.state, current: rec.currentState}, err
	}

	var fErr *fatalError
	isFatal := errors.As(stateErr, &fErr) && fErr != nil
	var raErr *retryAfterError
	hasRetryAfter := errors.As(stateErr, &raErr) && raErr != nil

	attempts := fresh.stateAttempts + 1
	errCode := CodeStepFailed
	if isFatal && fErr != nil && fErr.code != "" {
		errCode = fErr.code
	}

	w.log.WarnContext(ctx, "workflow: state attempt failed",
		append([]any{
			slog.String("run", fresh.id),
			slog.String("workflow", fresh.workflow),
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
		nextSeq := fresh.dispatchSeq + 1
		nextTransSeq := fresh.transitions + 1
		if _, err := tx.Exec(recCtx, insertTransitionSQL,
			fresh.id, nextTransSeq, fresh.client.String(), string(sd.name), string(sd.kind),
			"RETRY", nil, nil, attempts, errCode, nil, nil, nil,
			startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
		); err != nil {
			return turn{}, err
		}
		if _, err := tx.Exec(recCtx,
			`UPDATE fw_workflow_runs
			 SET state = 'RETRYING', state_attempts = $3, transitions = $4, wake_at = $5, dispatch_seq = $6, updated_at = $7
			 WHERE id = $1 AND client_id = $2`,
			fresh.id, fresh.client.String(), attempts, nextTransSeq, wakeAt, nextSeq, finishedAt,
		); err != nil {
			return turn{}, err
		}
		job, err := w.wakeJob(fresh.workflow, fresh.id, nextSeq, w.hopTime(finishedAt, wakeAt))
		if err != nil {
			return turn{}, err
		}
		if err := w.outbox.WriteDispatchJobs(recCtx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
			return turn{}, err
		}
		fresh.state = StateRetrying
		fresh.stateAttempts = attempts
		fresh.transitions = nextTransSeq
		fresh.wakeAt = &wakeAt
		if err := w.pushChanged(recCtx, cx, tx, fresh, finishedAt, true); err != nil {
			return turn{}, err
		}
		if err := tx.Commit(recCtx); err != nil {
			return turn{}, err
		}
		w.transitions.With(fresh.workflow, string(sd.name), "retry").Inc()
		return turn{workflow: fresh.workflow, state: StateRetrying, current: fresh.currentState, changed: true}, nil
	}

	// Permanent failure: transition to OnPermanentFailure compensation state if declared!
	if sd.errorTarget != "" {
		compSD := def.states[sd.errorTarget]
		if compSD != nil {
			nextTransSeq := fresh.transitions + 1
			nextSeq := fresh.dispatchSeq + 1
			if _, err := tx.Exec(recCtx, insertTransitionSQL,
				fresh.id, nextTransSeq, fresh.client.String(), string(sd.name), string(sd.kind),
				"FAILED", string(sd.errorTarget), nil, attempts, errCode, "State failed permanently; entering compensation state.", nil, nil,
				startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
			); err != nil {
				return turn{}, err
			}
			if _, err := tx.Exec(recCtx,
				`UPDATE fw_workflow_runs
				 SET state = 'RUNNING', current_state = $3, stage = $4, transitions = $5,
				     state_attempts = 0, wake_at = NULL, dispatch_seq = $6,
				     error_code = $7, error_step = $8, error_message = $9, updated_at = $10
				 WHERE id = $1 AND client_id = $2`,
				fresh.id, fresh.client.String(), string(sd.errorTarget), nullableString(compSD.stage),
				nextTransSeq, nextSeq, errCode, string(sd.name), "State failed permanently.", finishedAt,
			); err != nil {
				return turn{}, err
			}
			job, err := w.wakeJob(fresh.workflow, fresh.id, nextSeq, time.Time{})
			if err != nil {
				return turn{}, err
			}
			if err := w.outbox.WriteDispatchJobs(recCtx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
				return turn{}, err
			}
			fresh.state = StateRunning
			fresh.currentState = sd.errorTarget
			fresh.stage = compSD.stage
			fresh.transitions = nextTransSeq
			if err := w.pushChanged(recCtx, cx, tx, fresh, finishedAt, true); err != nil {
				return turn{}, err
			}
			if err := tx.Commit(recCtx); err != nil {
				return turn{}, err
			}
			w.transitions.With(fresh.workflow, string(sd.name), "failed").Inc()
			return turn{workflow: fresh.workflow, state: StateRunning, current: sd.errorTarget, changed: true}, nil
		}
	}

	// No compensation state: mark run FAILED (recoverable via operator Retry). A non-retryable
	// error is told from retries that ran out.
	failMsg := "State failed after exhausting retries."
	if isFatal {
		failMsg = "State failed permanently."
	}
	nextTransSeq := fresh.transitions + 1
	if _, err := tx.Exec(recCtx, insertTransitionSQL,
		fresh.id, nextTransSeq, fresh.client.String(), string(sd.name), string(sd.kind),
		"FAILED", nil, nil, attempts, errCode, failMsg, nil, nil,
		startedAt, finishedAt, finishedAt.Sub(startedAt).Milliseconds(),
	); err != nil {
		return turn{}, err
	}
	fresh.transitions = nextTransSeq
	fresh.stateAttempts = attempts
	w.transitions.With(fresh.workflow, string(sd.name), "failed").Inc()
	return w.endRun(recCtx, cx, tx, fresh, StateFailed, errCode, failMsg, "", finishedAt)
}

func (w *Workflows) endRun(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *runRecord, terminal RunState, errCode, errMsg, actor string, now time.Time) (turn, error) {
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

func safelyTx(ctx context.Context, cx fw.Context, tx *database.Tx, sd *stateDef, meta RunMeta, rawData jsontext.Value) (out erasedTransition, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("workflow state %q panicked: %v", sd.name, r)
		}
	}()
	return sd.runTx(ctx, cx, tx, meta, rawData)
}

func safelyExt(ctx context.Context, cx fw.Context, sd *stateDef, meta RunMeta, attempt, maxAttempts int, rawData jsontext.Value) (out erasedTransition, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("workflow state %q panicked: %v", sd.name, r)
		}
	}()
	return sd.runExt(ctx, cx, meta, attempt, maxAttempts, rawData)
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
