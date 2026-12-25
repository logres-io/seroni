package workflow

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
)

type lifecycleCheckpoint struct {
	AfterID string `json:"afterId,omitzero"`
	Total   int64  `json:"total,omitzero"`
}

const lifecycleBatchSize = 200

// RegisterClientLifecycle registers the workflow module's OnExport and OnPurge hooks on reg so
// client offboarding exports a client's workflow runs and their transitions as NDJSON and purges all
// six fw_workflow_* tables.
func (w *Workflows) RegisterClientLifecycle(reg *clientlifecycle.Registry) error {
	if reg == nil {
		return nil
	}
	if err := clientlifecycle.OnExport(reg, "workflows", w.exportClient); err != nil {
		return err
	}
	return clientlifecycle.OnPurge(reg, "workflows", w.purgeClient)
}

// exportedRun is a line of runs-NNNN.ndjson: never the input, the data, the output or an error's text.
type exportedRun struct {
	ID            string    `json:"id"`
	Workflow      string    `json:"workflow"`
	Version       int       `json:"version"`
	State         string    `json:"state"`
	CurrentState  string    `json:"currentState"`
	StartedBy     string    `json:"startedBy,omitzero"`
	CorrelationID string    `json:"correlationId"`
	CreatedAt     time.Time `json:"createdAt"`
	StartedAt     time.Time `json:"startedAt,omitzero"`
	FinishedAt    time.Time `json:"finishedAt,omitzero"`
	ErrorCode     string    `json:"errorCode,omitzero"`
}

// exportedTransition is a line of transitions-NNNN.ndjson.
type exportedTransition struct {
	RunID       string    `json:"runId"`
	Seq         int       `json:"seq"`
	StateName   string    `json:"stateName"`
	StateKind   string    `json:"stateKind"`
	Outcome     string    `json:"outcome"`
	NextState   string    `json:"nextState,omitzero"`
	SignalToken string    `json:"signalToken,omitzero"`
	Attempts    int       `json:"attempts"`
	ErrorCode   string    `json:"errorCode,omitzero"`
	ActorID     string    `json:"actorId,omitzero"`
	StartedAt   time.Time `json:"startedAt"`
	FinishedAt  time.Time `json:"finishedAt"`
	DurationMs  int64     `json:"durationMs"`
}

// exportClient writes one page of the client's runs and their transitions, as two files.
func (w *Workflows) exportClient(ctx context.Context, cx fw.Context, s *clientlifecycle.ExportStep[lifecycleCheckpoint]) (clientlifecycle.Outcome[lifecycleCheckpoint], error) {
	var none clientlifecycle.Outcome[lifecycleCheckpoint]
	runs, err := collect(ctx, s.Tx.Conn(), func(rows pgx.Rows, r *exportedRun) error {
		var started, finished *time.Time
		if err := rows.Scan(&r.ID, &r.Workflow, &r.Version, &r.State, &r.CurrentState, &r.StartedBy, &r.CorrelationID,
			&r.CreatedAt, &started, &finished, &r.ErrorCode); err != nil {
			return err
		}
		if started != nil {
			r.StartedAt = *started
		}
		if finished != nil {
			r.FinishedAt = *finished
		}
		return nil
	}, `SELECT id, workflow, version, state, current_state, COALESCE(started_by, ''),
	           correlation_id, created_at, started_at, finished_at, COALESCE(error_code, '')
	    FROM fw_workflow_runs WHERE client_id = $1 AND id > $2 ORDER BY id LIMIT $3`,
		cx.Client().String(), s.Checkpoint.AfterID, lifecycleBatchSize)
	if err != nil {
		return none, err
	}
	total := s.Checkpoint.Total + int64(len(runs))
	if len(runs) == 0 {
		return s.Done(total), nil
	}
	ids := make([]string, len(runs))
	for i, r := range runs {
		ids[i] = r.ID
	}
	transitions, err := collect(ctx, s.Tx.Conn(), func(rows pgx.Rows, t *exportedTransition) error {
		return rows.Scan(&t.RunID, &t.Seq, &t.StateName, &t.StateKind, &t.Outcome, &t.NextState, &t.SignalToken,
			&t.Attempts, &t.ErrorCode, &t.ActorID, &t.StartedAt, &t.FinishedAt, &t.DurationMs)
	}, `SELECT run_id, seq, state_name, state_kind, outcome, COALESCE(next_state, ''), COALESCE(signal_token, ''),
	           attempts, COALESCE(error_code, ''), COALESCE(actor_id, ''), started_at, finished_at, duration_ms
	    FROM fw_workflow_transitions WHERE client_id = $1 AND run_id = ANY($2) ORDER BY run_id, seq`,
		cx.Client().String(), ids)
	if err != nil {
		return none, err
	}
	if err := writeLines(ctx, s, "runs", runs); err != nil {
		return none, err
	}
	if err := writeLines(ctx, s, "transitions", transitions); err != nil {
		return none, err
	}
	if len(runs) == lifecycleBatchSize {
		return s.Continue(lifecycleCheckpoint{AfterID: ids[len(ids)-1], Total: total}), nil
	}
	return s.Done(total), nil
}

func collect[T any](ctx context.Context, conn database.Conn, scan func(pgx.Rows, *T) error, query string, args ...any) ([]T, error) {
	rows, err := conn.Query(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []T
	for rows.Next() {
		var one T
		if err := scan(rows, &one); err != nil {
			return nil, err
		}
		out = append(out, one)
	}
	return out, rows.Err()
}

// writeLines writes items as {name}-{step}.ndjson, and no file when there are none.
func writeLines[T any](ctx context.Context, s *clientlifecycle.ExportStep[lifecycleCheckpoint], name string, items []T) error {
	if len(items) == 0 {
		return nil
	}
	var buf bytes.Buffer
	for _, item := range items {
		b, err := json.Marshal(item)
		if err != nil {
			return err
		}
		buf.Write(b)
		buf.WriteByte('\n')
	}
	return s.Write(ctx, fmt.Sprintf("%s-%04d.ndjson", name, s.Number), "application/x-ndjson", &buf)
}

// purgeClient deletes one page of the client's runs with everything of theirs. Taking the lock of
// each active run first waits for a delivery that is running it and turns away the next one, which
// then finds no run: deleting an active run is what cancels it. The last step sweeps all six tables.
func (w *Workflows) purgeClient(ctx context.Context, cx fw.Context, s *clientlifecycle.Step[lifecycleCheckpoint]) (clientlifecycle.Outcome[lifecycleCheckpoint], error) {
	var none clientlifecycle.Outcome[lifecycleCheckpoint]
	conn := s.Tx.Conn()
	client := cx.Client().String()
	type found struct {
		id    string
		ended bool
	}
	page, err := collect(ctx, conn, func(rows pgx.Rows, f *found) error { return rows.Scan(&f.id, &f.ended) },
		`SELECT id, state IN ('COMPLETED', 'FAILED', 'CANCELLED') FROM fw_workflow_runs WHERE client_id = $1 ORDER BY id LIMIT $2`,
		client, lifecycleBatchSize)
	if err != nil {
		return none, err
	}
	ids := make([]string, len(page))
	for i, f := range page {
		ids[i] = f.id
		if f.ended {
			continue
		}
		if _, err := conn.Exec(ctx, waitRunLockSQL, f.id); err != nil {
			return none, err
		}
	}
	more := len(page) == lifecycleBatchSize
	var deleted int64
	// the runs last, so that a run is found again until everything of it is gone
	for _, t := range []struct{ name, run string }{
		{"fw_workflow_waits", "run_id"},
		{"fw_workflow_unique_keys", "run_id"},
		{"fw_workflow_attributes", "run_id"},
		{"fw_workflow_resumes", "run_id"},
		{"fw_workflow_transitions", "run_id"},
		{"fw_workflow_runs", "id"},
	} {
		tag, err := conn.Exec(ctx, "DELETE FROM "+t.name+" WHERE client_id = $1 AND (NOT $2 OR "+t.run+" = ANY($3))", client, more, ids)
		if err != nil {
			return none, err
		}
		deleted = tag.RowsAffected()
	}
	total := s.Checkpoint.Total + deleted
	if more {
		return s.Continue(lifecycleCheckpoint{Total: total}), nil
	}
	var remaining int64
	if err := conn.QueryRow(ctx, `SELECT COUNT(*) FROM fw_workflow_runs WHERE client_id = $1`, client).Scan(&remaining); err != nil {
		return none, err
	}
	return s.Done(total).Remaining(remaining), nil
}
