// Package longruntest stands in for the platform in an application's tests of its long-running
// operations: it reads the dispatch jobs of runs from the outbox and delivers them to the module in
// process, the way the platform delivers them to the named dispatch endpoint. It is test support:
// in production the platform delivers the jobs, and nothing in a service polls the outbox for them.
//
//	platform := longruntest.New(runs, db, clock)
//	// ... run the use case that starts a run ...
//	n, err := platform.Run(ctx) // deliver every job that is due, and the jobs those write
package longruntest

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"strings"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/jobrows"
	"seroni.logres.io/go/longrun"
)

// ServicePrincipal is the principal the deliveries run as: the stand-in for the application's
// service account.
const ServicePrincipal = "svc_longruntest"

// maxDeliveries bounds one [Platform.Run]: a run that never ends is a failed test, not a hung one.
const maxDeliveries = 10_000

// Job is a dispatch job of a run as it lies in the outbox.
type Job struct {
	// ID is the job's id (the outbox row's).
	ID string
	// Code is the job's code, {application}:long-run:{kind}; TargetURL where it is delivered.
	Code, TargetURL string
	// Client is the client the job names.
	Client fw.ClientID
	// Delivery is the job's payload.
	Delivery longrun.Delivery
	// ScheduledFor is when the job may first be delivered; zero for at once.
	ScheduledFor time.Time
	// MessageGroup is the job's message group, "" for none.
	MessageGroup string
}

// Platform delivers the jobs of runs from one database's outbox to one module.
type Platform struct {
	runs  *longrun.Runs
	db    *database.DB
	clock fw.Clock
	// done are the acknowledged jobs; notBefore the deferred ones and when they are due again.
	done      map[string]bool
	notBefore map[string]time.Time
}

// New makes a stand-in that delivers to runs the jobs found in db's outbox. clock is the
// application's clock: a job with a scheduled time is delivered once the clock has reached it.
func New(runs *longrun.Runs, db *database.DB, clock fw.Clock) *Platform {
	return &Platform{runs: runs, db: db, clock: clock, done: map[string]bool{}, notBefore: map[string]time.Time{}}
}

// rows returns the jobs of runs in the outbox that have not been acknowledged, as they lie there.
func (p *Platform) rows(ctx context.Context) ([]jobrows.Job, error) {
	all, err := jobrows.Read(ctx, p.db.Pool(), false, func(target string) bool {
		return strings.HasSuffix(target, "/dispatch/"+longrun.EndpointName)
	})
	if err != nil {
		return nil, fmt.Errorf("longruntest: %w", err)
	}
	out := all[:0]
	for _, row := range all {
		if !p.done[row.ID] {
			out = append(out, row)
		}
	}
	return out, nil
}

func jobOf(row jobrows.Job) (Job, error) {
	job := Job{ID: row.ID, Code: row.Code, TargetURL: row.TargetURL, MessageGroup: row.MessageGroup, ScheduledFor: row.ScheduledFor}
	var err error
	if job.Client, err = fw.ParseClientID(row.ClientCode); err != nil {
		return Job{}, fmt.Errorf("longruntest: outbox row %s names no client: %w", row.ID, err)
	}
	if err := json.Unmarshal([]byte(row.Payload), &job.Delivery); err != nil {
		return Job{}, fmt.Errorf("longruntest: outbox row %s: the payload: %w", row.ID, err)
	}
	return job, nil
}

// Jobs returns the jobs of runs in the outbox that have not been acknowledged, in the order they
// were written.
func (p *Platform) Jobs(ctx context.Context) ([]Job, error) {
	rows, err := p.rows(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]Job, 0, len(rows))
	for _, row := range rows {
		job, err := jobOf(row)
		if err != nil {
			return nil, err
		}
		out = append(out, job)
	}
	return out, nil
}

// Context is the Context a delivery of job runs with: the job's client and the service principal.
func (p *Platform) Context(job Job) fw.Context {
	return fw.ServiceContextFor(job.Client, fw.MustPrincipalID(ServicePrincipal))
}

// Deliver delivers one job to the module, whether or not it is due, and returns what the module
// answered. An acknowledged job is not listed by [Platform.Jobs] again; a deferred one is due again
// after the wait; after an error (a 503 in production) the job stays as it was, to be delivered
// again.
func (p *Platform) Deliver(ctx context.Context, job Job) (longrun.Disposition, error) {
	out, err := p.runs.Deliver(ctx, p.Context(job), job.Delivery)
	if err != nil {
		return out, err
	}
	if out.RetryIn > 0 {
		p.notBefore[job.ID] = p.clock.Now().Add(out.RetryIn)
		return out, nil
	}
	p.done[job.ID] = true
	return out, nil
}

// Run delivers every job that is due by the clock, in the order written, and the jobs those
// deliveries write, until none is due. It returns how many deliveries it made. A job scheduled for
// later (a retry after its backoff, the timer of a time limit) stays in the outbox until the clock
// is moved past its time and Run is called again.
func (p *Platform) Run(ctx context.Context) (int, error) {
	n := 0
	for n < maxDeliveries {
		rows, err := p.rows(ctx)
		if err != nil {
			return n, err
		}
		row, ok := jobrows.Due(rows, p.clock.Now(), p.notBefore)
		if !ok {
			return n, nil
		}
		due, err := jobOf(row)
		if err != nil {
			return n, err
		}
		if _, err := p.Deliver(ctx, due); err != nil {
			return n, err
		}
		n++
	}
	return n, errors.New("longruntest: the runs did not come to rest: a step keeps continuing, or a job is deferred without end")
}
