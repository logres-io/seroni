package clientlifecycle

import (
	"context"
	"errors"
	"time"

	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
)

// Reconciled is what one pass of the reconcile did.
type Reconciled struct {
	// Listed is how many clients the platform listed; Differences how many answers changed a row.
	Listed, Differences int
	// Failures is how many failed transitions it recorded; Purges how many purges it started;
	// Reports how many reports it repeated.
	Failures, Purges, Reports int
}

// base is the Context the module's own work runs in: no client, no principal.
func base() fw.Context { return fw.ContextFor(fw.PlatformClient) }

// fill is the first listing, tried every 15 seconds until it succeeds while the registry has never
// been filled (contract section 4.2).
func (r *Registry) fill(ctx context.Context) error {
	_, err := r.Reconcile(ctx)
	return err
}

// Reconcile compares the registry with the platform's listing and applies every difference with
// the use case an announcement would run; then it repairs what a lost message would leave stuck: a
// transition whose run ended without finishing, a purge whose instant has passed, a report the
// platform has not acknowledged (contract section 4.3). The loop client-lifecycle-reconcile runs it
// every client-lifecycle.reconcile-interval; an operator runs it from the admin section.
func (r *Registry) Reconcile(ctx context.Context) (Reconciled, error) {
	var out Reconciled
	if r.isStatic {
		return out, nil
	}
	source, _, _ := r.platform()
	if source == nil {
		return out, errors.New("clientlifecycle: the module is not connected to the platform (logres.ServeClientLifecycle)")
	}
	// Read stored rows before listing the platform so a client inserted concurrently while List
	// is in flight is not in rows and cannot be mistaken for gone.
	rows, err := readAll(ctx, r.db)
	if err != nil {
		r.reconciled.With("failed").Inc()
		return out, err
	}
	list, err := source.List(ctx)
	if err != nil {
		r.reconciled.With("unavailable").Inc()
		return out, err
	}
	out.Listed = len(list)
	byCode := map[fw.ClientID]Client{}
	for _, c := range rows {
		byCode[c.Code] = c
	}
	seen := map[fw.ClientID]bool{}
	var failed error
	for _, a := range list {
		if a.Client.IsZero() {
			continue
		}
		seen[a.Client] = true
		row, known := byCode[a.Client]
		if known && row.PlatformID == a.PlatformID && !newer(a.Revision, row.PlatformRevision, row.PlatformStatus) {
			continue
		}
		changed, err := r.apply(ctx, base(), a.Client, a, true, "reconcile")
		if err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		if changed || !known {
			out.Differences++
			r.differences.Inc()
		}
	}
	for _, c := range rows {
		if seen[c.Code] || c.PlatformStatus == PlatformGone || c.PlatformID == "" {
			continue
		}
		// Confirm absence with a direct lookup before marking a client gone: a listing may omit
		// a client transiently (pagination or concurrent changes).
		a, found, err := source.One(ctx, c.PlatformID)
		if err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		if found {
			if a.Client.IsZero() {
				continue
			}
			if c.PlatformID == a.PlatformID && a.Revision <= c.PlatformRevision {
				continue
			}
			changed, err := r.apply(ctx, base(), a.Client, a, true, "reconcile")
			if err != nil {
				failed = errors.Join(failed, err)
				continue
			}
			if changed {
				out.Differences++
				r.differences.Inc()
			}
			continue
		}
		if _, err := r.apply(ctx, base(), c.Code, PlatformState{PlatformID: c.PlatformID, Client: c.Code}, false, "reconcile"); err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		out.Differences++
		r.differences.Inc()
	}
	r.lastListed.Store(r.clock.Now().UnixNano())
	r.filled.Store(true)
	if err := r.repair(ctx, &out); err != nil {
		failed = errors.Join(failed, err)
	}
	if err := r.measure(ctx); err != nil {
		failed = errors.Join(failed, err)
	}
	if failed != nil {
		r.reconciled.With("partial").Inc()
		r.log.WarnContext(ctx, "client lifecycle: the reconcile could not apply everything; the next pass tries again", errlog.Args(failed)...)
		return out, failed
	}
	r.reconciled.With("done").Inc()
	return out, nil
}

// repair finds what a lost message left stuck.
func (r *Registry) repair(ctx context.Context, out *Reconciled) error {
	rows, err := readAll(ctx, r.db)
	if err != nil {
		return err
	}
	var failed error
	now := r.clock.Now()
	for _, c := range rows {
		cx := base().ForClient(c.Code)
		if c.RunID != "" {
			run, found, err := r.runs.Read(ctx, cx, c.RunID)
			if err != nil {
				failed = errors.Join(failed, err)
				continue
			}
			code := ""
			switch {
			case !found:
				code = "RUN_LOST"
			case run.State == longrun.Failed:
				code = run.ErrorCode
			case run.State == longrun.Cancelled:
				code = "RUN_CANCELLED"
			case run.State == longrun.Succeeded:
				code = "RUN_ENDED_UNFINISHED"
			}
			if code == "" {
				continue
			}
			committed, err := r.uc.recordFailure.Run(ctx, cx, command{Client: c.Code, Run: c.RunID, FailureCode: code})
			if err != nil {
				failed = errors.Join(failed, err)
				continue
			}
			r.forget(c.Code)
			if committed.Changed() {
				out.Failures++
				r.log.WarnContext(ctx, "client lifecycle: a transition failed", "client", c.Code.String(),
					"transition", c.RunTransition, "failure_code", code, "failures", c.Failures+1)
			}
			continue
		}
		if c.State == Offboarding && !c.PurgeAt.After(now) {
			err := r.startPurge(ctx, base(), c.Code, c.OffboardingID, "reconcile", "")
			switch {
			case err == nil:
				if row, found, _ := r.State(ctx, c.Code); found && row.State == Purging {
					out.Purges++
				}
			case errors.Is(err, errBusy):
			default:
				failed = errors.Join(failed, err)
			}
		}
	}
	unreported, err := r.unreported(ctx)
	if err != nil {
		return errors.Join(failed, err)
	}
	for _, id := range unreported {
		if err := r.report(ctx, id); err != nil {
			failed = errors.Join(failed, err)
			continue
		}
		out.Reports++
	}
	return failed
}

func (r *Registry) unreported(ctx context.Context) ([]string, error) {
	rows, err := r.db.Pool().Query(ctx, "SELECT id FROM fw_client_purges WHERE reported_at IS NULL ORDER BY id LIMIT 100")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// measure sets the gauges: clients per state, those stuck, those overdue.
func (r *Registry) measure(ctx context.Context) error {
	rows, err := readAll(ctx, r.db)
	if err != nil {
		return err
	}
	now := r.clock.Now()
	per, stuck := map[State]int{}, map[State]int{}
	overdue := 0
	for _, c := range rows {
		per[c.State]++
		if c.RunID == "" && c.FailureCode != "" && (c.Failures >= r.attempts || c.FailureCode == FailureDateTooNear ||
			c.FailureCode == FailureExportNotDone || c.FailureCode == FailureClaimRefused || c.FailureCode == FailureGoneWithoutOffboarding) {
			stuck[c.State]++
		}
		if overdueAt(c, now) {
			overdue++
		}
	}
	for _, s := range State("").EnumValues() {
		r.clients.With(s).Set(float64(per[State(s)]))
		r.stuck.With(s).Set(float64(stuck[State(s)]))
	}
	r.overdue.Set(float64(overdue))
	if overdue > 0 {
		r.log.ErrorContext(ctx, "client lifecycle: client purges are overdue", "overdue", overdue)
	}
	return nil
}

// overdueAt says a client's purge is late: it should have started (OFFBOARDING past purge_at) or
// finished (PURGING past the platform's date).
func overdueAt(c Client, now time.Time) bool {
	switch c.State {
	case Offboarding:
		return !c.PurgeAt.IsZero() && !c.PurgeAt.After(now)
	case Purging:
		return !c.OffboardDate.IsZero() && !c.OffboardDate.After(now)
	case Onboarding, Active, Suspended, Purged:
	}
	return false
}
