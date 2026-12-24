package workflow

import (
	"context"
	"encoding/json/jsontext"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/usecase"
)

func contextForRunClient(cx fw.Context, client fw.ClientID) fw.Context {
	out := fw.ContextFor(client).WithCorrelation(cx.Correlation())
	if pr, ok := cx.Principal(); ok {
		out = out.WithPrincipal(pr)
	}
	return out
}

// ListFilter filters [Workflows.List].
type ListFilter struct {
	ClientID   string // empty = cx.Client(); set only by callers with cross-client permission
	AllClients bool
	Workflow   string
	State      RunState
	AttrName   string
	AttrValue  string
	Overdue    bool
	Since      *time.Time
	After      string
	Limit      int
}

// ListPage is one cursor-paged slice of workflow runs.
type ListPage struct {
	Items      []RunView `json:"items"`
	NextCursor string    `json:"nextCursor,omitzero"`
}

// PendingWaitsFilter filters [Workflows.PendingWaits] for building authenticated business inboxes.
type PendingWaitsFilter struct {
	Workflow          string
	AssigneeRole      string
	AssigneePrincipal string
	Limit             int
}

// View loads a single run's safe view (without payloads) for cx.Client(). Returns (RunView{}, false, nil)
// when not found.
func (w *Workflows) View(ctx context.Context, cx fw.Context, runID string) (RunView, bool, error) {
	if cx.IsZero() {
		return RunView{}, false, fw.ErrZeroContext
	}
	rec, err := readRun(ctx, w.db.Pool(), runID, cx.Client())
	if err != nil || rec == nil {
		return RunView{}, false, err
	}
	v, err := w.buildRunView(ctx, rec)
	return v, err == nil, err
}

// ViewAnyClient loads a single run's safe view across clients (for platform operators).
func (w *Workflows) ViewAnyClient(ctx context.Context, runID string) (RunView, bool, error) {
	rec, err := scanRun(w.db.Pool().QueryRow(ctx, selectRunAnyClientSQL, runID))
	if err != nil || rec == nil {
		return RunView{}, false, err
	}
	v, err := w.buildRunView(ctx, rec)
	return v, err == nil, err
}

// Detail loads a run's safe view, transition waterfall, and run-highlighted Mermaid diagram.
func (w *Workflows) Detail(ctx context.Context, cx fw.Context, runID string, allClients bool) (RunDetail, bool, error) {
	var rec *runRecord
	var err error
	if allClients {
		rec, err = scanRun(w.db.Pool().QueryRow(ctx, selectRunAnyClientSQL, runID))
	} else {
		if cx.IsZero() {
			return RunDetail{}, false, fw.ErrZeroContext
		}
		rec, err = readRun(ctx, w.db.Pool(), runID, cx.Client())
	}
	if err != nil || rec == nil {
		return RunDetail{}, false, err
	}
	view, err := w.buildRunView(ctx, rec)
	if err != nil {
		return RunDetail{}, false, err
	}
	transitions, err := w.loadTransitions(ctx, rec.id, rec.client)
	if err != nil {
		return RunDetail{}, false, err
	}
	mermaid := ""
	if d := w.def(rec.workflow); d != nil {
		mermaid = d.mermaidForRun(view, transitions)
	}
	return RunDetail{Run: view, Transitions: transitions, Mermaid: mermaid}, true, nil
}

// Payload loads a run's sensitive input, durable data, pinned flags, and output. Callers MUST
// enforce {app}:admin:workflows:inspect-payload and answer Cache-Control: no-store.
func (w *Workflows) Payload(ctx context.Context, cx fw.Context, runID string, allClients bool) (PayloadView, bool, error) {
	var rec *runRecord
	var err error
	if allClients {
		rec, err = scanRun(w.db.Pool().QueryRow(ctx, selectRunAnyClientSQL, runID))
	} else {
		if cx.IsZero() {
			return PayloadView{}, false, fw.ErrZeroContext
		}
		rec, err = readRun(ctx, w.db.Pool(), runID, cx.Client())
	}
	if err != nil || rec == nil {
		return PayloadView{}, false, err
	}
	// Write an immutable audit row whenever payloads are revealed.
	if !cx.IsZero() {
		// No audit row, no payload: a failure here is the caller's error.
		if err := w.auditPayloadRead(ctx, cx, rec); err != nil {
			return PayloadView{}, false, fmt.Errorf("workflow: audit the reading of a payload: %w", err)
		}
	}
	return PayloadView{
		RunID:       rec.id,
		Purged:      rec.purgedAt != nil,
		Input:       rec.input,
		Data:        rec.data,
		PinnedFlags: rec.pinnedFlags,
		Output:      rec.output,
	}, true, nil
}

// List returns a cursor-paged list of workflow runs, newest first.
func (w *Workflows) List(ctx context.Context, cx fw.Context, f ListFilter) (ListPage, error) {
	if !f.AllClients && cx.IsZero() {
		return ListPage{}, fw.ErrZeroContext
	}
	limit := f.Limit
	if limit <= 0 {
		limit = 25
	}
	if limit > 200 {
		limit = 200
	}

	var where []string
	var args []any
	add := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}

	if !f.AllClients {
		where = append(where, "r.client_id = "+add(cx.Client().String()))
	} else if f.ClientID != "" {
		where = append(where, "r.client_id = "+add(f.ClientID))
	}
	if f.Workflow != "" {
		where = append(where, "r.workflow = "+add(f.Workflow))
	}
	if f.State != "" {
		where = append(where, "r.state = "+add(string(f.State)))
	}
	if f.Overdue {
		nowArg := add(w.clock.Now())
		where = append(where, "r.state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED') AND ((r.wake_at IS NOT NULL AND r.wake_at < "+nowArg+") OR (r.deadline_at IS NOT NULL AND r.deadline_at < "+nowArg+"))")
	}
	if f.Since != nil && !f.Since.IsZero() {
		where = append(where, "r.created_at >= "+add(*f.Since))
	}
	if f.After != "" {
		where = append(where, "r.id < "+add(f.After))
	}
	if f.AttrName != "" {
		nameArg := add(f.AttrName)
		if f.AttrValue != "" {
			valArg := add(f.AttrValue)
			where = append(where, "EXISTS (SELECT 1 FROM fw_workflow_attributes a WHERE a.run_id = r.id AND a.client_id = r.client_id AND a.name = "+nameArg+" AND a.value = "+valArg+")")
		} else {
			where = append(where, "EXISTS (SELECT 1 FROM fw_workflow_attributes a WHERE a.run_id = r.id AND a.client_id = r.client_id AND a.name = "+nameArg+")")
		}
	}

	q := `SELECT r.id, r.client_id, r.workflow, r.version, r.state, r.current_state, COALESCE(r.stage, ''),
		COALESCE(r.started_by, ''), r.correlation_id, COALESCE(r.start_traceparent, ''),
		r.dispatch_seq, r.transitions, r.state_attempts, r.wake_at,
		r.created_at, r.updated_at, r.started_at, r.finished_at, r.deadline_at,
		r.cancel_requested_at, COALESCE(r.cancel_requested_by, ''), COALESCE(r.cancel_reason, ''),
		r.purge_when_finished, r.purged_at, r.progress_pushed_at,
		NULL::jsonb, NULL::jsonb, NULL::jsonb, NULL::jsonb,
		COALESCE(r.error_code, ''), COALESCE(r.error_step, ''), COALESCE(r.error_message, '')
		FROM fw_workflow_runs r`
	if len(where) > 0 {
		q += " WHERE " + strings.Join(where, " AND ")
	}
	q += " ORDER BY r.id DESC LIMIT " + add(limit+1)

	rows, err := w.db.Pool().Query(ctx, q, args...)
	if err != nil {
		return ListPage{}, err
	}
	defer rows.Close()

	var recs []*runRecord
	for rows.Next() {
		rec, err := scanRun(rows)
		if err != nil {
			return ListPage{}, err
		}
		if rec != nil {
			recs = append(recs, rec)
		}
	}
	if err := rows.Err(); err != nil {
		return ListPage{}, err
	}

	nextCursor := ""
	if len(recs) > limit {
		recs = recs[:limit]
		nextCursor = recs[len(recs)-1].id
	}
	items := make([]RunView, 0, len(recs))
	for _, rec := range recs {
		v, err := w.buildRunView(ctx, rec)
		if err != nil {
			return ListPage{}, err
		}
		items = append(items, v)
	}
	return ListPage{Items: items, NextCursor: nextCursor}, nil
}

// PendingWaits lists active waiting tasks for cx.Client() matching f, ordered by soonest timeout
// first, for building authenticated business approval/task inboxes.
func (w *Workflows) PendingWaits(ctx context.Context, cx fw.Context, f PendingWaitsFilter) ([]PendingWait, error) {
	if cx.IsZero() {
		return nil, fw.ErrZeroContext
	}
	limit := f.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	where := []string{"w.client_id = $1", "w.waiting = TRUE", "r.state = 'WAITING'"}
	args := []any{cx.Client().String()}
	add := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	if f.Workflow != "" {
		where = append(where, "r.workflow = "+add(f.Workflow))
	}
	if f.AssigneeRole != "" {
		where = append(where, "w.assignee_role = "+add(f.AssigneeRole))
	}
	if f.AssigneePrincipal != "" {
		where = append(where, "w.assignee_principal = "+add(f.AssigneePrincipal))
	}
	q := `SELECT w.run_id, r.workflow, w.token, COALESCE(w.state_name, ''), COALESCE(w.label, ''),
		COALESCE(w.assignee_role, ''), COALESCE(w.assignee_principal, ''), w.timeout_at, w.created_at
		FROM fw_workflow_waits w
		JOIN fw_workflow_runs r ON r.id = w.run_id AND r.client_id = w.client_id
		WHERE ` + strings.Join(where, " AND ") + `
		ORDER BY w.timeout_at ASC NULLS LAST, w.created_at ASC
		LIMIT ` + add(limit)

	rows, err := w.db.Pool().Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []PendingWait
	for rows.Next() {
		var p PendingWait
		if err := rows.Scan(&p.RunID, &p.Workflow, &p.Token, &p.StateName, &p.Label, &p.AssigneeRole, &p.AssigneePrincipal, &p.TimeoutAt, &p.CreatedAt); err != nil {
			return nil, err
		}
		attrs, err := readAttrs(ctx, w.db.Pool(), p.RunID, cx.Client())
		if err != nil {
			return nil, err
		}
		if len(attrs) > 0 {
			p.Attributes = attrs
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// ---- Operator interventions (audited!) ---------------------------------------------------------

// OperatorRetry resets a FAILED (and non-purged) run back to QUEUED at its failing state with
// attempts reset to 0 and enqueues an immediate wake-up job. Records a transition entry and audit row.
func (w *Workflows) OperatorRetry(ctx context.Context, cx fw.Context, runID, reason string, allClients bool) (RunView, error) {
	if cx.IsZero() {
		return RunView{}, fw.ErrZeroContext
	}
	tx, err := w.db.Pool().Begin(ctx)
	if err != nil {
		return RunView{}, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	var locked bool
	if err := tx.QueryRow(ctx, lockRunSQL, runID).Scan(&locked); err != nil {
		return RunView{}, err
	}
	if !locked {
		return RunView{}, usecase.Conflict(usecase.MustErrorCode("WORKFLOW_BUSY"), "This workflow run is currently advancing; try again.")
	}
	var rec *runRecord
	if allClients {
		rec, err = scanRun(tx.QueryRow(ctx, selectRunAnyClientSQL, runID))
	} else {
		rec, err = readRun(ctx, tx, runID, cx.Client())
	}
	if err != nil {
		return RunView{}, err
	}
	if rec == nil {
		return RunView{}, usecase.NotFound(usecase.MustErrorCode("WORKFLOW_NOT_FOUND"), "Workflow run not found.")
	}
	if rec.state != StateFailed {
		return RunView{}, usecase.BusinessRule(usecase.MustErrorCode("WORKFLOW_NOT_FAILED"), "Only a failed workflow run can be retried.")
	}
	if rec.purgedAt != nil {
		return RunView{}, usecase.BusinessRule(usecase.MustErrorCode("WORKFLOW_PURGED"), "A purged workflow run cannot be retried.")
	}

	now := w.clock.Now()
	actor := ""
	if pr, ok := cx.Principal(); ok {
		actor = pr.String()
	}
	nextSeq := rec.dispatchSeq + 1
	nextTransSeq := rec.transitions + 1
	if _, err := tx.Exec(ctx, insertTransitionSQL,
		rec.id, nextTransSeq, rec.client.String(), string(rec.currentState), "SYSTEM",
		"OPERATOR_RETRY", string(rec.currentState), nil, 1, nil, nullableString(reason), nil, nullableString(actor),
		now, now, int64(0),
	); err != nil {
		return RunView{}, err
	}
	if _, err := tx.Exec(ctx,
		`UPDATE fw_workflow_runs
		 SET state = 'RUNNING', transitions = $3, state_attempts = 0, wake_at = NULL,
		     finished_at = NULL, error_code = NULL, error_step = NULL, error_message = NULL,
		     dispatch_seq = $4, updated_at = $5
		 WHERE id = $1 AND client_id = $2`,
		rec.id, rec.client.String(), nextTransSeq, nextSeq, now,
	); err != nil {
		return RunView{}, err
	}
	runCx := contextForRunClient(cx, rec.client)
	if _, _, ok := w.endpoint(); ok {
		job, err := w.wakeJob(rec.workflow, rec.id, nextSeq, time.Time{})
		if err != nil {
			return RunView{}, err
		}
		if err := w.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), runCx, []usecase.DispatchJob{job}); err != nil {
			return RunView{}, err
		}
	}
	if err := w.outbox.WriteAudit(ctx, dbtx.New(tx), usecase.AuditEntry{
		EntityType:      AuditEntityType,
		EntityID:        rec.id,
		Operation:       "OperatorRetryWorkflow",
		Data:            []usecase.AuditField{usecase.Field("reason", reason)},
		HasData:         reason != "",
		PrincipalID:     actor,
		PerformedAt:     now,
		Source:          w.applicationCode(),
		CorrelationID:   cx.Correlation().String(),
		ApplicationCode: w.applicationCode(),
		Client:          rec.client,
	}); err != nil {
		return RunView{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return RunView{}, err
	}
	v, _, err := w.ViewAnyClient(ctx, rec.id)
	return v, err
}

// OperatorCancel marks an active run cancelled with reason and wakes it immediately.
func (w *Workflows) OperatorCancel(ctx context.Context, cx fw.Context, runID, reason string, allClients bool) (RunView, error) {
	if cx.IsZero() {
		return RunView{}, fw.ErrZeroContext
	}
	tx, err := w.db.Pool().Begin(ctx)
	if err != nil {
		return RunView{}, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	var rec *runRecord
	if allClients {
		rec, err = scanRun(tx.QueryRow(ctx, selectRunAnyClientSQL, runID))
	} else {
		rec, err = readRun(ctx, tx, runID, cx.Client())
	}
	if err != nil {
		return RunView{}, err
	}
	if rec == nil {
		return RunView{}, usecase.NotFound(usecase.MustErrorCode("WORKFLOW_NOT_FOUND"), "Workflow run not found.")
	}
	runCx := contextForRunClient(cx, rec.client)
	changed, err := w.markCancelInTx(ctx, dbtx.New(tx), runCx, rec.client, rec.id, reason)
	if err != nil {
		return RunView{}, err
	}
	if changed {
		actor := ""
		if pr, ok := cx.Principal(); ok {
			actor = pr.String()
		}
		if err := w.outbox.WriteAudit(ctx, dbtx.New(tx), usecase.AuditEntry{
			EntityType:      AuditEntityType,
			EntityID:        rec.id,
			Operation:       "OperatorCancelWorkflow",
			Data:            []usecase.AuditField{usecase.Field("reason", reason)},
			HasData:         reason != "",
			PrincipalID:     actor,
			PerformedAt:     w.clock.Now(),
			Source:          w.applicationCode(),
			CorrelationID:   cx.Correlation().String(),
			ApplicationCode: w.applicationCode(),
			Client:          rec.client,
		}); err != nil {
			return RunView{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return RunView{}, err
	}
	v, _, err := w.ViewAnyClient(ctx, rec.id)
	return v, err
}

// OperatorWake enqueues an immediate wake-up dispatch job for an active run (to recover a stranded run).
func (w *Workflows) OperatorWake(ctx context.Context, cx fw.Context, runID string, allClients bool) (RunView, error) {
	if cx.IsZero() {
		return RunView{}, fw.ErrZeroContext
	}
	tx, err := w.db.Pool().Begin(ctx)
	if err != nil {
		return RunView{}, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	var rec *runRecord
	if allClients {
		rec, err = scanRun(tx.QueryRow(ctx, selectRunAnyClientSQL, runID))
	} else {
		rec, err = readRun(ctx, tx, runID, cx.Client())
	}
	if err != nil {
		return RunView{}, err
	}
	if rec == nil {
		return RunView{}, usecase.NotFound(usecase.MustErrorCode("WORKFLOW_NOT_FOUND"), "Workflow run not found.")
	}
	if rec.state.Terminal() {
		v, err := w.buildRunView(ctx, rec)
		return v, err
	}
	now := w.clock.Now()
	nextSeq := rec.dispatchSeq + 1
	if _, err := tx.Exec(ctx, `UPDATE fw_workflow_runs SET dispatch_seq = $3, updated_at = $4 WHERE id = $1 AND client_id = $2`,
		rec.id, rec.client.String(), nextSeq, now); err != nil {
		return RunView{}, err
	}
	runCx := contextForRunClient(cx, rec.client)
	if _, _, ok := w.endpoint(); ok {
		job, err := w.wakeJob(rec.workflow, rec.id, nextSeq, time.Time{})
		if err != nil {
			return RunView{}, err
		}
		if err := w.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), runCx, []usecase.DispatchJob{job}); err != nil {
			return RunView{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return RunView{}, err
	}
	v, _, err := w.ViewAnyClient(ctx, rec.id)
	return v, err
}

func (w *Workflows) auditPayloadRead(ctx context.Context, cx fw.Context, rec *runRecord) error {
	tx, err := w.db.Pool().Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()
	actor := ""
	if p, ok := cx.Principal(); ok {
		actor = p.String()
	}
	if err := w.outbox.WriteAudit(ctx, dbtx.New(tx), usecase.AuditEntry{
		EntityType:      AuditEntityType,
		EntityID:        rec.id,
		Operation:       "InspectWorkflowPayload",
		PrincipalID:     actor,
		PerformedAt:     w.clock.Now(),
		Source:          w.applicationCode(),
		CorrelationID:   cx.Correlation().String(),
		ApplicationCode: w.applicationCode(),
		Client:          rec.client,
	}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// OperatorSignal delivers a manual signal payload to a waiting run whose workflow kind was declared
// with [AllowOperatorSignal]. The token must be one of that run's own waits; any other token answers
// not found, so a kind without the option cannot be signalled through the id of a run that has it.
func (w *Workflows) OperatorSignal(ctx context.Context, cx fw.Context, runID, token string, payload jsontext.Value, reason string, allClients bool) (RunView, error) {
	if cx.IsZero() {
		return RunView{}, fw.ErrZeroContext
	}
	if len(payload) > w.maxPayload {
		return RunView{}, usecase.Validation(usecase.MustErrorCode(CodePayloadTooLarge), "Signal payload exceeds maximum allowed size.")
	}
	tx, err := w.db.Pool().Begin(ctx)
	if err != nil {
		return RunView{}, err
	}
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	var rec *runRecord
	if allClients {
		rec, err = scanRun(tx.QueryRow(ctx, selectRunAnyClientSQL, runID))
	} else {
		rec, err = readRun(ctx, tx, runID, cx.Client())
	}
	if err != nil {
		return RunView{}, err
	}
	if rec == nil {
		return RunView{}, usecase.NotFound(usecase.MustErrorCode("WORKFLOW_NOT_FOUND"), "Workflow run not found.")
	}
	def := w.def(rec.workflow)
	if def == nil || !def.spec.allowManualSignal {
		return RunView{}, usecase.BusinessRule(usecase.MustErrorCode("WORKFLOW_SIGNAL_NOT_ALLOWED"),
			"Manual operator signalling is not enabled for this workflow kind.")
	}
	runCx := contextForRunClient(cx, rec.client)
	delivered, err := w.deliverSignalInTx(ctx, dbtx.New(tx), runCx, rec.client, rec.id, token, payload)
	if err != nil {
		return RunView{}, err
	}
	if !delivered {
		return RunView{}, usecase.NotFound(usecase.MustErrorCode(CodeWaitNotFound), "No active wait matches this token.")
	}
	actor := ""
	if pr, ok := cx.Principal(); ok {
		actor = pr.String()
	}
	if err := w.outbox.WriteAudit(ctx, dbtx.New(tx), usecase.AuditEntry{
		EntityType: AuditEntityType,
		EntityID:   rec.id,
		Operation:  "OperatorSignalWorkflow",
		Data: []usecase.AuditField{
			usecase.Field("token", token),
			usecase.Field("reason", reason),
		},
		HasData:         true,
		PrincipalID:     actor,
		PerformedAt:     w.clock.Now(),
		Source:          w.applicationCode(),
		CorrelationID:   cx.Correlation().String(),
		ApplicationCode: w.applicationCode(),
		Client:          rec.client,
	}); err != nil {
		return RunView{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return RunView{}, err
	}
	v, _, err := w.ViewAnyClient(ctx, rec.id)
	return v, err
}

// ---- helpers -----------------------------------------------------------------------------------

func (w *Workflows) buildRunView(ctx context.Context, rec *runRecord) (RunView, error) {
	attrs, err := readAttrs(ctx, w.db.Pool(), rec.id, rec.client)
	if err != nil {
		return RunView{}, err
	}
	waits, err := w.loadWaits(ctx, rec.id, rec.client)
	if err != nil {
		return RunView{}, err
	}
	var stages []Stage
	if d := w.def(rec.workflow); d != nil && len(d.spec.stages) > 0 {
		stages = slices.Clone(d.spec.stages)
	}
	v := RunView{
		ID:                rec.id,
		ClientID:          rec.client.String(),
		Workflow:          rec.workflow,
		Version:           int32(rec.version), //nolint:gosec // small version integer
		State:             rec.state,
		CurrentState:      string(rec.currentState),
		Stage:             rec.stage,
		Stages:            stages,
		StartedBy:         rec.startedBy,
		CorrelationID:     rec.correlation,
		Transitions:       int32(rec.transitions),   //nolint:gosec // bounded by MaxTransitions
		StateAttempts:     int32(rec.stateAttempts), //nolint:gosec // bounded by MaxStepRetries
		WakeAt:            rec.wakeAt,
		CreatedAt:         rec.createdAt,
		StartedAt:         rec.startedAt,
		UpdatedAt:         rec.updatedAt,
		FinishedAt:        rec.finishedAt,
		DeadlineAt:        rec.deadlineAt,
		CancelRequested:   rec.cancelAt != nil,
		CancelReason:      rec.cancelReason,
		PurgeWhenFinished: rec.purgeWhenFinished,
		Purged:            rec.purgedAt != nil,
		ErrorCode:         rec.errorCode,
		ErrorStep:         rec.errorStep,
		ErrorMessage:      rec.errorMessage,
		Topic:             w.topic(rec.id),
	}
	if len(attrs) > 0 {
		v.Attributes = attrs
	}
	if len(waits) > 0 {
		v.ActiveWaits = waits
	}
	return v, nil
}

func (w *Workflows) loadWaits(ctx context.Context, runID string, client fw.ClientID) ([]WaitView, error) {
	rows, err := w.db.Pool().Query(ctx,
		`SELECT token, COALESCE(state_name, ''), waiting, timeout_at, COALESCE(assignee_role, ''),
		        COALESCE(assignee_principal, ''), COALESCE(label, ''), created_at
		 FROM fw_workflow_waits
		 WHERE run_id = $1 AND client_id = $2
		 ORDER BY created_at ASC`,
		runID, client.String(),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []WaitView
	for rows.Next() {
		var wv WaitView
		if err := rows.Scan(&wv.Token, &wv.StateName, &wv.Waiting, &wv.TimeoutAt, &wv.AssigneeRole, &wv.AssigneePrincipal, &wv.Label, &wv.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, wv)
	}
	return out, rows.Err()
}

func (w *Workflows) loadTransitions(ctx context.Context, runID string, client fw.ClientID) ([]TransitionView, error) {
	rows, err := w.db.Pool().Query(ctx,
		`SELECT seq, state_name, state_kind, outcome, COALESCE(next_state, ''), COALESCE(signal_token, ''),
		        attempts, COALESCE(error_code, ''), COALESCE(error_message, ''), COALESCE(actor_id, ''),
		        started_at, finished_at, duration_ms
		 FROM fw_workflow_transitions
		 WHERE run_id = $1 AND client_id = $2
		 ORDER BY seq ASC`,
		runID, client.String(),
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TransitionView
	for rows.Next() {
		var tv TransitionView
		if err := rows.Scan(&tv.Seq, &tv.StateName, &tv.StateKind, &tv.Outcome, &tv.NextState, &tv.SignalToken,
			&tv.Attempts, &tv.ErrorCode, &tv.ErrorMessage, &tv.ActorID,
			&tv.StartedAt, &tv.FinishedAt, &tv.DurationMs); err != nil {
			return nil, err
		}
		out = append(out, tv)
	}
	return out, rows.Err()
}

// Ensure fmt is used if error formatting is needed.
var _ = fmt.Errorf
