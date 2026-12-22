package workflow

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/trace"
)

// Background repair loop identifiers and service principal.
const (
	RepairLoopName  = "workflows-repair"
	RepairLockName  = "fw-workflows-repair"
	RepairPrincipal = "svc_workflow_repair"

	repairLease = 5 * time.Minute
	repairPage  = 100
)

var (
	repairFirstDelay = time.Minute
	repairPrincipal  = fw.MustPrincipalID(RepairPrincipal)
)

// selectOverdueSQL finds the runs whose wake-up is overdue. A RUNNING run has no wake time: its
// hand-over job was lost when nothing has touched it for longer than any attempt can take ($4). The
// state condition is the predicate of the partial index fw_workflow_runs_active, so a pass reads
// the active runs only, however many ended ones the partitions hold.
const selectOverdueSQL = `SELECT r.id, r.client_id, r.workflow, r.correlation_id, r.dispatch_seq
	FROM fw_workflow_runs r
	WHERE r.state NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
	  AND r.id > $2
	  AND (
	    (r.wake_at IS NOT NULL AND r.wake_at < $1)
	    OR (r.deadline_at IS NOT NULL AND r.deadline_at < $1)
	    OR (r.state = 'QUEUED' AND r.created_at < $1)
	    OR (r.state = 'RUNNING' AND r.updated_at < $4)
	    OR (r.state = 'WAITING' AND EXISTS (
	        SELECT 1 FROM fw_workflow_resumes rs
	        WHERE rs.run_id = r.id AND rs.consumed_at IS NULL AND rs.created_at < $1
	    ))
	  )
	ORDER BY r.id ASC
	LIMIT $3`

type overdueRun struct {
	id, client, workflow, correlation string
	seq                               int
}

// Repair runs one pass of the repair loop now and returns how many stranded runs were advanced.
// In normal operation a pass finds nothing; every repaired run is counted in
// fw_workflow_repaired_total and logged at WARN.
func (w *Workflows) Repair(ctx context.Context) (int, error) {
	before := w.clock.Now().Add(-w.repairGrace)
	repaired, after := 0, ""
	var failed []error
	for ctx.Err() == nil {
		page, err := w.findOverdue(ctx, before, before.Add(-MaxStepTimeout), after)
		if err != nil {
			return repaired, errors.Join(append(failed, err)...)
		}
		for _, o := range page {
			after = o.id
			ok, err := w.repairOne(ctx, o)
			if err != nil {
				failed = append(failed, fmt.Errorf("run %s: %w", o.id, err))
				continue
			}
			if ok {
				repaired++
			}
		}
		if len(page) < repairPage {
			break
		}
	}
	return repaired, errors.Join(failed...)
}

func (w *Workflows) findOverdue(ctx context.Context, before, runningBefore time.Time, after string) ([]overdueRun, error) {
	rows, err := w.db.Pool().Query(ctx, selectOverdueSQL, before, after, repairPage, runningBefore)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []overdueRun
	for rows.Next() {
		var o overdueRun
		if err := rows.Scan(&o.id, &o.client, &o.workflow, &o.correlation, &o.seq); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// repairOne advances one run. A panic is this run's failure: the pass goes on with the next run.
func (w *Workflows) repairOne(ctx context.Context, o overdueRun) (advanced bool, err error) {
	defer func() {
		if p := recover(); p != nil {
			advanced, err = false, errlog.Recovered(p)
			w.log.ErrorContext(ctx, "workflow: repairing a run panicked; the pass goes on",
				append([]any{slog.String("run", o.id), slog.String("workflow", o.workflow)}, errlog.Args(err)...)...)
		}
	}()
	client, err := fw.ParseClientID(o.client)
	if err != nil {
		return false, err
	}
	cx := fw.ServiceContextFor(client, repairPrincipal)
	if c, err := fw.ParseCorrelationID(o.correlation); err == nil {
		cx = cx.WithCorrelation(c)
	}
	ctx, span := trace.Start(fw.WithLogContext(ctx, cx), "workflow repair")
	defer span.End()

	t, err := w.deliver(ctx, cx, Delivery{Run: o.id, Seq: o.seq})
	if err != nil {
		span.Fail(err)
		w.log.WarnContext(ctx, "workflow: repair could not advance stranded run; will retry next pass",
			append([]any{slog.String("run", o.id), slog.String("workflow", o.workflow)}, errlog.Args(err)...)...)
		return false, err
	}
	if !t.changed {
		return false, nil
	}
	w.repaired.With(o.workflow).Inc()
	w.log.WarnContext(ctx, "workflow repaired: stranded run advanced by repair loop (dispatch job may have been lost)",
		slog.String("run", o.id), slog.String("workflow", o.workflow))
	return true, nil
}
