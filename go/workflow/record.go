package workflow

import (
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/fw"
)

// RunState is the lifecycle state of a workflow run.
type RunState string

// Workflow run lifecycle states.
const (
	StateQueued    RunState = "QUEUED"
	StateRunning   RunState = "RUNNING"
	StateSleeping  RunState = "SLEEPING"
	StateWaiting   RunState = "WAITING"
	StateRetrying  RunState = "RETRYING"
	StateCompleted RunState = "COMPLETED"
	StateFailed    RunState = "FAILED"
	StateCancelled RunState = "CANCELLED"
)

// Terminal reports whether a run in state s can no longer advance on its own.
func (s RunState) Terminal() bool {
	return s == StateCompleted || s == StateFailed || s == StateCancelled
}

// Active reports whether the run still counts against active limits and holds unique/wait keys.
func (s RunState) Active() bool { return !s.Terminal() }

// Framework error codes recorded on failed runs.
const (
	CodeLimit                = "WORKFLOW_LIMIT"
	CodeAlreadyActive        = "WORKFLOW_ALREADY_ACTIVE"
	CodeTokenInUse           = "WORKFLOW_TOKEN_IN_USE"
	CodeWaitNotFound         = "WORKFLOW_WAIT_NOT_FOUND"
	CodePayloadTooLarge      = "WORKFLOW_PAYLOAD_TOO_LARGE"
	CodeStepFailed           = "STEP_FAILED"
	CodeTimedOut             = "TIMED_OUT"
	CodeMaxTransitions       = "MAX_TRANSITIONS_EXCEEDED"
	CodeUndeclaredTransition = "UNDECLARED_TRANSITION"
	CodeDecodeFailed         = "DATA_DECODE_FAILED"
	CodeUnknownState         = "UNKNOWN_STATE"
)

// RunView is the safe public/admin view of a workflow run (never includes input, data, or output
// payloads; those require explicit RBAC-gated payload inspection).
type RunView struct {
	ID                string            `json:"id"`
	ClientID          string            `json:"clientId"`
	Workflow          string            `json:"workflow"`
	Version           int32             `json:"version"`
	State             RunState          `json:"state"`
	CurrentState      string            `json:"currentState"`
	Stage             string            `json:"stage,omitzero"`
	Stages            []Stage           `json:"stages,omitzero"`
	StartedBy         string            `json:"startedBy,omitzero"`
	CorrelationID     string            `json:"correlationId"`
	Transitions       int32             `json:"transitions"`
	StateAttempts     int32             `json:"stateAttempts,omitzero"`
	WakeAt            *time.Time        `json:"wakeAt,omitzero"`
	CreatedAt         time.Time         `json:"createdAt"`
	StartedAt         *time.Time        `json:"startedAt,omitzero"`
	UpdatedAt         time.Time         `json:"updatedAt"`
	FinishedAt        *time.Time        `json:"finishedAt,omitzero"`
	DeadlineAt        *time.Time        `json:"deadlineAt,omitzero"`
	CancelRequested   bool              `json:"cancelRequested"`
	CancelReason      string            `json:"cancelReason,omitzero"`
	PurgeWhenFinished bool              `json:"purgeWhenFinished"`
	Purged            bool              `json:"purged"`
	ErrorCode         string            `json:"errorCode,omitzero"`
	ErrorStep         string            `json:"errorStep,omitzero"`
	ErrorMessage      string            `json:"errorMessage,omitzero"`
	Attributes        map[string]string `json:"attributes,omitzero"`
	ActiveWaits       []WaitView        `json:"activeWaits,omitzero"`
	Topic             string            `json:"topic,omitzero"`
}

// WaitView describes one active wait token owned by a run.
type WaitView struct {
	Token             string     `json:"token"`
	StateName         string     `json:"stateName,omitzero"`
	Waiting           bool       `json:"waiting"`
	TimeoutAt         *time.Time `json:"timeoutAt,omitzero"`
	AssigneeRole      string     `json:"assigneeRole,omitzero"`
	AssigneePrincipal string     `json:"assigneePrincipal,omitzero"`
	Label             string     `json:"label,omitzero"`
	CreatedAt         time.Time  `json:"createdAt"`
}

// TransitionView is one immutable entry in a run's execution waterfall.
type TransitionView struct {
	Seq          int32     `json:"seq"`
	StateName    string    `json:"stateName"`
	StateKind    string    `json:"stateKind"`
	Outcome      string    `json:"outcome"`
	NextState    string    `json:"nextState,omitzero"`
	SignalToken  string    `json:"signalToken,omitzero"`
	Attempts     int32     `json:"attempts"`
	ErrorCode    string    `json:"errorCode,omitzero"`
	ErrorMessage string    `json:"errorMessage,omitzero"`
	ActorID      string    `json:"actorId,omitzero"`
	StartedAt    time.Time `json:"startedAt"`
	FinishedAt   time.Time `json:"finishedAt"`
	DurationMs   int64     `json:"durationMs"`
}

// RunDetail combines a run's view, transition waterfall, and run-highlighted Mermaid diagram.
type RunDetail struct {
	Run         RunView          `json:"run"`
	Transitions []TransitionView `json:"transitions"`
	Mermaid     string           `json:"mermaid,omitzero"`
}

// PayloadView holds sensitive run payloads returned only through RBAC-gated inspection.
type PayloadView struct {
	RunID       string         `json:"runId"`
	Purged      bool           `json:"purged"`
	Input       jsontext.Value `json:"input,omitzero"`
	Data        jsontext.Value `json:"data,omitzero"`
	PinnedFlags jsontext.Value `json:"pinnedFlags,omitzero"`
	Output      jsontext.Value `json:"output,omitzero"`
}

// PendingWait is one active business-user wait/task item returned by [Workflows.PendingWaits].
type PendingWait struct {
	RunID             string            `json:"runId"`
	Workflow          string            `json:"workflow"`
	Token             string            `json:"token"`
	StateName         string            `json:"stateName"`
	Label             string            `json:"label,omitzero"`
	AssigneeRole      string            `json:"assigneeRole,omitzero"`
	AssigneePrincipal string            `json:"assigneePrincipal,omitzero"`
	TimeoutAt         *time.Time        `json:"timeoutAt,omitzero"`
	CreatedAt         time.Time         `json:"createdAt"`
	Attributes        map[string]string `json:"attributes,omitzero"`
}

// DefinitionSummary describes one registered workflow for admin inspection and Process sync.
type DefinitionSummary struct {
	Name              string   `json:"name"`
	Description       string   `json:"description,omitzero"`
	Version           int32    `json:"version"`
	InitialState      string   `json:"initialState"`
	States            []string `json:"states"`
	Stages            []Stage  `json:"stages,omitzero"`
	PurgeWhenFinished bool     `json:"purgeWhenFinished"`
	AllowManualSignal bool     `json:"allowManualSignal"`
	Mermaid           string   `json:"mermaid"`
}

// runRecord is the internal row scanned from fw_workflow_runs.
type runRecord struct {
	id                string
	client            fw.ClientID
	workflow          string
	version           int
	state             RunState
	currentState      StateName
	stage             string
	startedBy         string
	correlation       string
	startTraceparent  string
	dispatchSeq       int
	transitions       int
	stateAttempts     int
	wakeAt            *time.Time
	createdAt         time.Time
	updatedAt         time.Time
	startedAt         *time.Time
	finishedAt        *time.Time
	deadlineAt        *time.Time
	cancelAt          *time.Time
	cancelBy          string
	cancelReason      string
	purgeWhenFinished bool
	purgedAt          *time.Time
	pushedAt          *time.Time
	input             jsontext.Value
	data              jsontext.Value
	pinnedFlags       jsontext.Value
	output            jsontext.Value
	errorCode         string
	errorStep         string
	errorMessage      string
}

const (
	// Advisory lock keys (distinct namespaces from longrun).
	lockRunSQL = `SELECT pg_try_advisory_xact_lock(hashtext('fw_workflow_run'), hashtext($1))`
	// waitRunLockSQL waits for the delivery that has the run
	waitRunLockSQL = `SELECT pg_advisory_xact_lock(hashtext('fw_workflow_run'), hashtext($1))`
	lockKindSQL    = `SELECT pg_advisory_xact_lock(hashtext('fw_workflow_kind'), hashtext($1 || ':' || $2))`

	countActiveSQL = `SELECT COUNT(*) FROM fw_workflow_runs
		WHERE client_id = $1 AND workflow = $2 AND state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')`

	insertRunSQL = `INSERT INTO fw_workflow_runs (
		id, client_id, workflow, version, state, current_state, stage, started_by,
		correlation_id, start_traceparent, dispatch_seq, transitions, state_attempts,
		created_at, updated_at, deadline_at, purge_when_finished, input, data, pinned_flags
	) VALUES (
		$1, $2, $3, $4, 'QUEUED', $5, $6, $7,
		$8, $9, 1, 0, 0,
		$10, $10, $11, $12, $13, $14, $15
	)`

	selectRunSQL = `SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage, ''),
		COALESCE(started_by, ''), correlation_id, COALESCE(start_traceparent, ''),
		dispatch_seq, transitions, state_attempts, wake_at,
		created_at, updated_at, started_at, finished_at, deadline_at,
		cancel_requested_at, COALESCE(cancel_requested_by, ''), COALESCE(cancel_reason, ''),
		purge_when_finished, purged_at, progress_pushed_at,
		input, data, pinned_flags, output,
		COALESCE(error_code, ''), COALESCE(error_step, ''), COALESCE(error_message, '')
		FROM fw_workflow_runs WHERE id = $1 AND client_id = $2`

	selectRunAnyClientSQL = `SELECT id, client_id, workflow, version, state, current_state, COALESCE(stage, ''),
		COALESCE(started_by, ''), correlation_id, COALESCE(start_traceparent, ''),
		dispatch_seq, transitions, state_attempts, wake_at,
		created_at, updated_at, started_at, finished_at, deadline_at,
		cancel_requested_at, COALESCE(cancel_requested_by, ''), COALESCE(cancel_reason, ''),
		purge_when_finished, purged_at, progress_pushed_at,
		input, data, pinned_flags, output,
		COALESCE(error_code, ''), COALESCE(error_step, ''), COALESCE(error_message, '')
		FROM fw_workflow_runs WHERE id = $1`

	markRunningSQL = `UPDATE fw_workflow_runs
		SET state = 'RUNNING', started_at = COALESCE(started_at, $3), updated_at = $3
		WHERE id = $1 AND client_id = $2 AND state = 'QUEUED'`

	insertTransitionSQL = `INSERT INTO fw_workflow_transitions (
		run_id, seq, client_id, state_name, state_kind, outcome, next_state, signal_token,
		attempts, error_code, error_message, detail, actor_id, started_at, finished_at, duration_ms
	) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`

	upsertAttrSQL = `INSERT INTO fw_workflow_attributes (run_id, name, client_id, value, updated_at)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (run_id, name) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`

	selectAttrsSQL = `SELECT name, value FROM fw_workflow_attributes WHERE run_id = $1 AND client_id = $2 ORDER BY name`

	insertUniqueKeySQL = `INSERT INTO fw_workflow_unique_keys (client_id, workflow, unique_key, run_id, created_at)
		VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`

	selectUniqueKeySQL = `SELECT run_id FROM fw_workflow_unique_keys WHERE client_id = $1 AND workflow = $2 AND unique_key = $3`

	deleteUniqueKeysByRunSQL = `DELETE FROM fw_workflow_unique_keys WHERE run_id = $1`

	insertClaimWaitSQL = `INSERT INTO fw_workflow_waits (client_id, token, run_id, waiting, created_at)
		VALUES ($1, $2, $3, FALSE, $4) ON CONFLICT DO NOTHING`

	upsertActiveWaitSQL = `INSERT INTO fw_workflow_waits (
		client_id, token, run_id, state_name, waiting, timeout_at, assignee_role, assignee_principal, label, created_at
	) VALUES ($1, $2, $3, $4, TRUE, $5, $6, $7, $8, $9)
	ON CONFLICT (client_id, token) DO UPDATE SET
		state_name = EXCLUDED.state_name,
		waiting = TRUE,
		timeout_at = EXCLUDED.timeout_at,
		assignee_role = EXCLUDED.assignee_role,
		assignee_principal = EXCLUDED.assignee_principal,
		label = EXCLUDED.label
	WHERE fw_workflow_waits.run_id = EXCLUDED.run_id`

	clearWaitingStateSQL = `UPDATE fw_workflow_waits
		SET waiting = FALSE, timeout_at = NULL, assignee_role = NULL, assignee_principal = NULL, label = NULL
		WHERE run_id = $1 AND waiting = TRUE`

	// releaseWaitRowsSQL releases the tokens of a wait that ended (and any row still marked
	// waiting, should the wait's tokens have changed since the run entered it).
	releaseWaitRowsSQL = `DELETE FROM fw_workflow_waits WHERE run_id = $1 AND (token = ANY($2) OR waiting) RETURNING token`

	// discardResumesSQL marks the unconsumed signals stored for released tokens consumed, without
	// running a handler.
	discardResumesSQL = `UPDATE fw_workflow_resumes SET consumed_at = $3 WHERE run_id = $1 AND token = ANY($2) AND consumed_at IS NULL`

	deleteWaitsByRunSQL = `DELETE FROM fw_workflow_waits WHERE run_id = $1`

	selectWaitOwnerSQL = `SELECT run_id, waiting FROM fw_workflow_waits WHERE client_id = $1 AND token = $2 FOR UPDATE`

	selectNextResumeSeqSQL = `SELECT COALESCE(MAX(seq), 0) + 1 FROM fw_workflow_resumes WHERE run_id = $1 AND token = $2`

	insertResumeSQL = `INSERT INTO fw_workflow_resumes (run_id, token, seq, client_id, payload, resumed_by, traceparent, created_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`

	selectNextUnconsumedResumeSQL = `SELECT token, seq, payload, COALESCE(resumed_by, ''), COALESCE(traceparent, '')
		FROM fw_workflow_resumes
		WHERE run_id = $1 AND token = ANY($2) AND consumed_at IS NULL
		ORDER BY created_at ASC, seq ASC
		LIMIT 1`

	markResumeConsumedSQL = `UPDATE fw_workflow_resumes SET consumed_at = $4 WHERE run_id = $1 AND token = $2 AND seq = $3`

	purgeResumesSQL     = `UPDATE fw_workflow_resumes SET payload = NULL WHERE run_id = $1`
	purgeTransitionsSQL = `UPDATE fw_workflow_transitions SET detail = NULL WHERE run_id = $1`

	markPushedSQL = `UPDATE fw_workflow_runs SET progress_pushed_at = $3 WHERE id = $1 AND client_id = $2`
)

func scanRun(row pgx.Row) (*runRecord, error) {
	var rec runRecord
	var clientStr, currentStr string
	var inputBytes, dataBytes, flagsBytes, outputBytes []byte
	err := row.Scan(
		&rec.id, &clientStr, &rec.workflow, &rec.version, &rec.state, &currentStr, &rec.stage,
		&rec.startedBy, &rec.correlation, &rec.startTraceparent,
		&rec.dispatchSeq, &rec.transitions, &rec.stateAttempts, &rec.wakeAt,
		&rec.createdAt, &rec.updatedAt, &rec.startedAt, &rec.finishedAt, &rec.deadlineAt,
		&rec.cancelAt, &rec.cancelBy, &rec.cancelReason,
		&rec.purgeWhenFinished, &rec.purgedAt, &rec.pushedAt,
		&inputBytes, &dataBytes, &flagsBytes, &outputBytes,
		&rec.errorCode, &rec.errorStep, &rec.errorMessage,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	cid, err := fw.ParseClientID(clientStr)
	if err != nil {
		return nil, err
	}
	rec.client = cid
	rec.currentState = StateName(currentStr)
	if len(inputBytes) > 0 {
		rec.input = jsontext.Value(inputBytes)
	}
	if len(dataBytes) > 0 {
		rec.data = jsontext.Value(dataBytes)
	}
	if len(flagsBytes) > 0 {
		rec.pinnedFlags = jsontext.Value(flagsBytes)
	}
	if len(outputBytes) > 0 {
		rec.output = jsontext.Value(outputBytes)
	}
	return &rec, nil
}

func readRun(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, id string, client fw.ClientID,
) (*runRecord, error) {
	return scanRun(q.QueryRow(ctx, selectRunSQL, id, client.String()))
}

func readAttrs(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, runID string, client fw.ClientID,
) (map[string]string, error) {
	rows, err := q.Query(ctx, selectAttrsSQL, runID, client.String())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		out[k] = v
	}
	return out, rows.Err()
}

func decodePinnedFlags(raw jsontext.Value) map[string]any {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	return m
}

func nullableString(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func nullableJSON(v jsontext.Value) any {
	if len(v) == 0 {
		return nil
	}
	return []byte(v)
}

func timeOf(t *time.Time) time.Time {
	if t == nil {
		return time.Time{}
	}
	return *t
}
