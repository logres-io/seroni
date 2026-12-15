package workflow

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"fmt"

	"seroni.logres.io/go/clientlifecycle"
	"seroni.logres.io/go/fw"
)

type lifecycleCheckpoint struct {
	AfterID string `json:"afterId,omitzero"`
	Total   int64  `json:"total,omitzero"`
}

const lifecycleBatchSize = 200

// RegisterClientLifecycle registers the workflow module's OnExport and OnPurge hooks on reg so
// client offboarding exports a client's workflow runs as NDJSON and purges all six fw_workflow_*
// tables cleanly.
func (w *Workflows) RegisterClientLifecycle(reg *clientlifecycle.Registry) error {
	if reg == nil {
		return nil
	}
	if err := clientlifecycle.OnExport(reg, "workflows", w.exportClient); err != nil {
		return err
	}
	return clientlifecycle.OnPurge(reg, "workflows", w.purgeClient)
}

func (w *Workflows) exportClient(ctx context.Context, cx fw.Context, s *clientlifecycle.ExportStep[lifecycleCheckpoint]) (clientlifecycle.Outcome[lifecycleCheckpoint], error) {
	conn := s.Tx.Conn()
	rows, err := conn.Query(ctx,
		`SELECT id, workflow, version, state, current_state, COALESCE(started_by, ''),
		        correlation_id, created_at, started_at, finished_at, COALESCE(error_code, '')
		 FROM fw_workflow_runs
		 WHERE client_id = $1 AND id > $2
		 ORDER BY id ASC
		 LIMIT $3`,
		cx.Client().String(), s.Checkpoint.AfterID, lifecycleBatchSize,
	)
	if err != nil {
		return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
	}
	defer rows.Close()

	var buf bytes.Buffer
	var lastID string
	var count int64
	for rows.Next() {
		var row struct {
			ID            string `json:"id"`
			Workflow      string `json:"workflow"`
			Version       int    `json:"version"`
			State         string `json:"state"`
			CurrentState  string `json:"currentState"`
			StartedBy     string `json:"startedBy,omitzero"`
			CorrelationID string `json:"correlationId"`
			CreatedAt     any    `json:"createdAt"`
			StartedAt     any    `json:"startedAt,omitzero"`
			FinishedAt    any    `json:"finishedAt,omitzero"`
			ErrorCode     string `json:"errorCode,omitzero"`
		}
		if err := rows.Scan(&row.ID, &row.Workflow, &row.Version, &row.State, &row.CurrentState,
			&row.StartedBy, &row.CorrelationID, &row.CreatedAt, &row.StartedAt, &row.FinishedAt, &row.ErrorCode); err != nil {
			return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
		}
		b, err := json.Marshal(row)
		if err != nil {
			return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
		}
		buf.Write(b)
		buf.WriteByte('\n')
		lastID = row.ID
		count++
	}
	if err := rows.Err(); err != nil {
		return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
	}
	if count > 0 {
		name := fmt.Sprintf("runs-%04d.ndjson", s.Number)
		if err := s.Write(ctx, name, "application/x-ndjson", bytes.NewReader(buf.Bytes())); err != nil {
			return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
		}
	}
	total := s.Checkpoint.Total + count
	if count == lifecycleBatchSize {
		return s.Continue(lifecycleCheckpoint{AfterID: lastID, Total: total}), nil
	}
	return s.Done(total), nil
}

func (w *Workflows) purgeClient(ctx context.Context, cx fw.Context, s *clientlifecycle.Step[lifecycleCheckpoint]) (clientlifecycle.Outcome[lifecycleCheckpoint], error) {
	conn := s.Tx.Conn()
	client := cx.Client().String()

	// Remove active-only tables first so no unique keys or wait tokens survive.
	if _, err := conn.Exec(ctx, `DELETE FROM fw_workflow_waits WHERE client_id = $1`, client); err != nil {
		return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
	}
	if _, err := conn.Exec(ctx, `DELETE FROM fw_workflow_unique_keys WHERE client_id = $1`, client); err != nil {
		return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
	}
	if _, err := conn.Exec(ctx, `DELETE FROM fw_workflow_attributes WHERE client_id = $1`, client); err != nil {
		return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
	}
	if _, err := conn.Exec(ctx, `DELETE FROM fw_workflow_resumes WHERE client_id = $1`, client); err != nil {
		return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
	}
	if _, err := conn.Exec(ctx, `DELETE FROM fw_workflow_transitions WHERE client_id = $1`, client); err != nil {
		return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
	}
	tag, err := conn.Exec(ctx, `DELETE FROM fw_workflow_runs WHERE client_id = $1`, client)
	if err != nil {
		return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
	}
	var remaining int64
	if err := conn.QueryRow(ctx, `SELECT COUNT(*) FROM fw_workflow_runs WHERE client_id = $1`, client).Scan(&remaining); err != nil {
		return clientlifecycle.Outcome[lifecycleCheckpoint]{}, err
	}
	return s.Done(tag.RowsAffected()).Remaining(remaining), nil
}
