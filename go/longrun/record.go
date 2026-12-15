package longrun

import (
	"context"
	"encoding/json/jsontext"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/fw"
)

// TableName is the table of the runs.
const TableName = "fw_long_runs"

// IDPrefix is the prefix of a run's id: run_<TSID>. The table is partitioned on it.
const IDPrefix = "run"

// State is where a run is (contract section 3.2).
type State string

// The states. SUCCEEDED, FAILED and CANCELLED are terminal: a run in one of them never changes.
const (
	// Queued is a run that was written and that no delivery has reached yet.
	Queued State = "QUEUED"
	// Running is a run a delivery has reached.
	Running State = "RUNNING"
	// Succeeded is a run whose last step returned the result.
	Succeeded State = "SUCCEEDED"
	// Failed is a run that a step failed, whose attempts ran out, or whose time limit passed.
	Failed State = "FAILED"
	// Cancelled is a run whose worker saw the cancel mark.
	Cancelled State = "CANCELLED"
)

// EnumValues implements openapi.EnumValuer.
func (State) EnumValues() []string {
	return []string{string(Queued), string(Running), string(Succeeded), string(Failed), string(Cancelled)}
}

// Terminal reports whether the state is one a run never leaves.
func (s State) Terminal() bool { return s == Succeeded || s == Failed || s == Cancelled }

// Run is a run as it was read: the record, for one client. The JSON values are as stored.
type Run struct {
	// ID is the run's id, run_<TSID>.
	ID string
	// Client is the client the run belongs to.
	Client fw.ClientID
	// Kind is the kind's name.
	Kind string
	// State is where the run is.
	State State
	// StartedBy is the principal that started the run; "" when none did.
	StartedBy string
	// CreatedAt is when the starting use case ran; UpdatedAt the last change.
	CreatedAt, UpdatedAt time.Time
	// StartedAt is the first delivery, FinishedAt the terminal transition; zero until then.
	StartedAt, FinishedAt time.Time
	// DeadlineAt is when an unfinished run is failed.
	DeadlineAt time.Time
	// CancelRequested says a cancel was asked for; CancelRequestedAt when.
	CancelRequested   bool
	CancelRequestedAt time.Time
	// Steps is how many steps have committed.
	Steps int
	// StepFailures is how many times in a row the current step failed; NextAttemptAt when it is
	// tried again (zero when no retry is waiting).
	StepFailures  int
	NextAttemptAt time.Time
	// Done and Total are the progress counts (a Total of 0: unknown); Detail the application's own
	// detail, nil when none.
	Done, Total int64
	Detail      jsontext.Value
	// Params is what the run was asked to do.
	Params jsontext.Value
	// Result is the small result of a run that succeeded; nil otherwise.
	Result jsontext.Value
	// Object is the large result; nil when the run has none.
	Object *Object
	// ErrorCode and ErrorMessage say why a run failed; "" otherwise.
	ErrorCode, ErrorMessage string
}

// record is a row of fw_long_runs as the worker reads it.
type record struct {
	id, client, kind string
	state            State
	principal        string
	correlation      string
	createdAt        time.Time
	updatedAt        time.Time
	startedAt        *time.Time
	finishedAt       *time.Time
	deadlineAt       time.Time
	cancelAt         *time.Time
	dispatchSeq      int
	steps            int
	stepFailures     int
	nextAttemptAt    *time.Time
	done, total      int64
	detail           *string
	pushedAt         *time.Time
	params           string
	checkpoint       *string
	result           *string
	objStore         *string
	objKey           *string
	objType          *string
	objName          *string
	objBytes         *int64
	errCode          *string
	errMessage       *string
}

const columns = "id, client_id, kind, state, coalesce(principal_id, ''), correlation_id, created_at, updated_at, started_at, finished_at, " +
	"deadline_at, cancel_requested_at, dispatch_seq, steps, step_failures, next_attempt_at, progress_done, progress_total, " +
	"progress_detail::text, progress_pushed_at, params::text, checkpoint::text, result::text, result_store, result_key, " +
	"result_content_type, result_filename, result_bytes, error_code, error_message"

const (
	selectOne = "SELECT " + columns + " FROM fw_long_runs WHERE id = $1 AND client_id = $2"

	insertRun = "INSERT INTO fw_long_runs (id, client_id, kind, state, principal_id, correlation_id, created_at, updated_at, deadline_at, params) " +
		"VALUES ($1, $2, $3, 'QUEUED', $4, $5, $6, $6, $7, $8::jsonb)"

	// lockKind serialises the starts of one client and kind, so that the count below is exact.
	lockKind    = "SELECT pg_advisory_xact_lock(hashtextextended('fw-long-runs:' || $1 || ':' || $2, 0))"
	countActive = "SELECT count(*) FROM fw_long_runs WHERE client_id = $1 AND kind = $2 AND state IN ('QUEUED', 'RUNNING')"

	// lockRun is the worker's lock on one run, for the length of a step; it never waits.
	lockRun = "SELECT pg_try_advisory_xact_lock(hashtextextended('fw-long-run:' || $1, 0))"

	markRunning = "UPDATE fw_long_runs SET state = 'RUNNING', started_at = $3, updated_at = $3 " +
		"WHERE id = $1 AND client_id = $2 AND state = 'QUEUED'"

	saveCheckpoint = "UPDATE fw_long_runs SET checkpoint = $5::jsonb, progress_done = $6, progress_total = $7, progress_detail = $8::jsonb, " +
		"steps = steps + 1, step_failures = 0, next_attempt_at = NULL, dispatch_seq = $9, updated_at = $10 " +
		"WHERE id = $1 AND client_id = $2 AND state = 'RUNNING' AND steps = $3 AND dispatch_seq = $4"

	saveSuccess = "UPDATE fw_long_runs SET state = 'SUCCEEDED', result = $5::jsonb, result_store = $6, result_key = $7, " +
		"result_content_type = $8, result_filename = $9, result_bytes = $10, steps = steps + 1, step_failures = 0, " +
		"progress_done = CASE WHEN progress_total > 0 THEN progress_total ELSE progress_done END, " +
		"next_attempt_at = NULL, finished_at = $11, updated_at = $11 " +
		"WHERE id = $1 AND client_id = $2 AND state = 'RUNNING' AND steps = $3 AND dispatch_seq = $4"

	// saveEnd ends a run without a result: FAILED or CANCELLED, from QUEUED or RUNNING.
	saveEnd = "UPDATE fw_long_runs SET state = $5, error_code = $6, error_message = $7, steps = steps + $8, next_attempt_at = NULL, " +
		"finished_at = $9, updated_at = $9 " +
		"WHERE id = $1 AND client_id = $2 AND state IN ('QUEUED', 'RUNNING') AND steps = $3 AND dispatch_seq = $4"

	saveRetry = "UPDATE fw_long_runs SET step_failures = step_failures + 1, next_attempt_at = $5, dispatch_seq = dispatch_seq + 1, updated_at = $6 " +
		"WHERE id = $1 AND client_id = $2 AND state = 'RUNNING' AND steps = $3 AND dispatch_seq = $4"

	markPushed = "UPDATE fw_long_runs SET progress_pushed_at = $3 WHERE id = $1 AND client_id = $2"

	requestCancel = "UPDATE fw_long_runs SET cancel_requested_at = $3, cancel_requested_by = $4, updated_at = $3 " +
		"WHERE id = $1 AND client_id = $2 AND state IN ('QUEUED', 'RUNNING') AND cancel_requested_at IS NULL"

	// selectOverdue is the repair loop's look (contract section 9.1): the active runs whose deadline
	// passed before $1, a page at a time. The condition on the state is the one of the partial index
	// fw_long_runs_active, which holds only the active runs, so each partition is read through that
	// index and the look costs what the active runs cost, not what the table holds.
	selectOverdue = "SELECT id, client_id, kind, correlation_id FROM fw_long_runs " +
		"WHERE state IN ('QUEUED', 'RUNNING') AND deadline_at < $1 AND id > $2 ORDER BY id LIMIT $3"
)

type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func scanRecord(row pgx.Row) (*record, error) {
	var r record
	err := row.Scan(&r.id, &r.client, &r.kind, &r.state, &r.principal, &r.correlation, &r.createdAt, &r.updatedAt, &r.startedAt, &r.finishedAt,
		&r.deadlineAt, &r.cancelAt, &r.dispatchSeq, &r.steps, &r.stepFailures, &r.nextAttemptAt, &r.done, &r.total,
		&r.detail, &r.pushedAt, &r.params, &r.checkpoint, &r.result, &r.objStore, &r.objKey,
		&r.objType, &r.objName, &r.objBytes, &r.errCode, &r.errMessage)
	if err != nil {
		return nil, err
	}
	return &r, nil
}

// readRecord reads one run of a client; nil when there is none.
func readRecord(ctx context.Context, q rowQuerier, id string, client fw.ClientID) (*record, error) {
	r, err := scanRecord(q.QueryRow(ctx, selectOne, id, client.String()))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return r, err
}

func (r *record) run() Run {
	out := Run{
		ID: r.id, Kind: r.kind, State: r.state, StartedBy: r.principal,
		CreatedAt: r.createdAt, UpdatedAt: r.updatedAt, DeadlineAt: r.deadlineAt,
		Steps: r.steps, StepFailures: r.stepFailures, Done: r.done, Total: r.total,
		Params: compact(r.params),
	}
	if c, err := fw.ParseClientID(r.client); err == nil {
		out.Client = c
	}
	out.StartedAt, out.FinishedAt = timeOf(r.startedAt), timeOf(r.finishedAt)
	out.NextAttemptAt = timeOf(r.nextAttemptAt)
	if r.cancelAt != nil {
		out.CancelRequested, out.CancelRequestedAt = true, *r.cancelAt
	}
	if r.detail != nil {
		out.Detail = compact(*r.detail)
	}
	if r.result != nil {
		out.Result = compact(*r.result)
	}
	if r.objStore != nil && r.objKey != nil {
		out.Object = &Object{Store: *r.objStore, Key: *r.objKey, ContentType: text(r.objType), FileName: text(r.objName)}
		if r.objBytes != nil {
			out.Object.Bytes = *r.objBytes
		}
	}
	out.ErrorCode, out.ErrorMessage = text(r.errCode), text(r.errMessage)
	return out
}

// compact is a stored JSON value without the spaces PostgreSQL writes a jsonb with.
func compact(text string) jsontext.Value {
	v := jsontext.Value(text)
	if err := v.Compact(); err != nil {
		return jsontext.Value(text) // not possible for a jsonb column's text
	}
	return v
}

func timeOf(t *time.Time) time.Time {
	if t == nil {
		return time.Time{}
	}
	return *t
}

func text(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
