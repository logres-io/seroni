package longrun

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

const (
	// RepairLoopName is the name of the repair loop (health check background:long-runs-repair).
	RepairLoopName = "long-runs-repair"
	// RepairLockName is the service lock that admits one replica to a pass of the repair loop, when
	// the module was built with [WithLocks].
	RepairLockName = "fw-long-runs-repair"
	// RepairPrincipal is the principal the repair loop acts as when it ends a run: the service, on
	// its own account. It is the principal of the run's end event.
	RepairPrincipal = "svc_longrun_repair"

	// repairLease is the lease of the loop's lock, refreshed while a pass runs.
	repairLease = 5 * time.Minute
	// repairPage is how many overdue runs one statement of a pass reads.
	repairPage = 100
)

// repairFirstDelay is the longest wait before the first pass after start-up: a replica that is
// restarted more often than longrun.repair-interval still looks.
var repairFirstDelay = time.Minute

var repairPrincipal = fw.MustPrincipalID(RepairPrincipal)

// Repair runs one pass of the repair loop now (contract section 9.1) and returns how many runs it
// ended. A pass looks for runs that are still QUEUED or RUNNING longer than longrun.repair-grace
// after their deadline: runs whose work job and whose deadline timer were both lost, which nothing
// else would ever end. Each one is given the delivery of its deadline timer, so it is ended the
// way the timer ends it: under the run's lock, by the guarded update, as FAILED with
// [CodeTimedOut], with the same push, event, log line and metrics. A run another delivery is
// working on is left for the next pass.
//
// In normal operation a pass finds nothing: the durable timer is what ends a run at its deadline.
// Every run a pass does end is counted in fw_longrun_repaired_total and logged at WARN, because it
// means the platform lost dispatch jobs.
//
// The loop calls it every longrun.repair-interval, behind the lock of [WithLocks]. Calling it
// directly takes no lock, and needs none: two passes at once end each run once. The failures of
// single runs are returned joined, after every run was tried.
func (r *Runs) Repair(ctx context.Context) (int, error) {
	before := r.clock.Now().Add(-r.repairGrace)
	repaired, after := 0, ""
	var failed []error
	for ctx.Err() == nil {
		page, err := r.overdue(ctx, before, after)
		if err != nil {
			return repaired, errors.Join(append(failed, err)...)
		}
		for _, o := range page {
			after = o.id
			ended, err := r.repairOne(ctx, o)
			if err != nil {
				failed = append(failed, fmt.Errorf("run %s: %w", o.id, err))
				continue
			}
			if ended {
				repaired++
			}
		}
		if len(page) < repairPage {
			break
		}
	}
	return repaired, errors.Join(failed...)
}

// overdueRun is an active run past its deadline and the grace, as a pass found it.
type overdueRun struct {
	id, client, kind, correlation string
}

func (r *Runs) overdue(ctx context.Context, before time.Time, after string) ([]overdueRun, error) {
	rows, err := r.db.Pool().Query(ctx, selectOverdue, before, after, repairPage)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []overdueRun
	for rows.Next() {
		var o overdueRun
		if err := rows.Scan(&o.id, &o.client, &o.kind, &o.correlation); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// repairOne delivers the deadline of one overdue run and reports whether that ended it.
func (r *Runs) repairOne(ctx context.Context, o overdueRun) (bool, error) {
	client, err := fw.ParseClientID(o.client)
	if err != nil {
		return false, err
	}
	cx := fw.ServiceContextFor(client, repairPrincipal)
	if c, err := fw.ParseCorrelationID(o.correlation); err == nil {
		cx = cx.WithCorrelation(c)
	}
	ctx, span := trace.Start(fw.WithLogContext(ctx, cx), "long-run repair")
	defer span.End()
	// the delivery of the run's deadline timer: the one way a run is timed out
	t, err := r.deliver(ctx, cx, Delivery{Run: o.id, Deadline: true})
	if err != nil {
		span.Fail(err)
		r.log.WarnContext(ctx, "long run: the repair loop could not end an overdue run; it is tried at the next pass",
			append([]any{slog.String("run", o.id), slog.String("kind", o.kind)}, errlog.Args(err)...)...)
		return false, err
	}
	if !t.ended {
		// finished in the meantime, or a delivery holds it and will time it out itself
		return false, nil
	}
	r.repaired.With(o.kind).Inc()
	r.log.WarnContext(ctx, "long run repaired: nothing had ended it at its deadline, so its dispatch jobs were lost",
		slog.String("run", o.id), slog.String("kind", o.kind))
	return true, nil
}
