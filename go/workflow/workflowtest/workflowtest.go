// Package workflowtest is the deterministic in-process stand-in for FlowCatalyst dispatch delivery
// in workflow tests (docs/contracts/workflows.md section 4/7). It reads workflow dispatch jobs
// written to outbox_messages and delivers every due job by the application's injected clock:
//
//	platform := workflowtest.New(wf, db, clock)
//	// ... start workflow inside a use case ...
//	_, err := platform.Run(ctx)
//	clock.Advance(72 * time.Hour)
//	_, err = platform.Run(ctx)
package workflowtest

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
	"seroni.logres.io/go/workflow"
)

// ServicePrincipal is the principal test deliveries run as.
const ServicePrincipal = "svc_workflowtest"

const maxDeliveries = 10_000

// Job is one workflow dispatch job sitting in outbox_messages.
type Job struct {
	ID           string
	Code         string
	TargetURL    string
	Client       fw.ClientID
	Delivery     workflow.Delivery
	ScheduledFor time.Time
	MessageGroup string
}

// Platform delivers workflow dispatch jobs from db's outbox to wf in process.
type Platform struct {
	wf        *workflow.Workflows
	db        *database.DB
	clock     fw.Clock
	done      map[string]bool
	notBefore map[string]time.Time
}

// New creates a deterministic test platform bound to wf, db, and clock.
func New(wf *workflow.Workflows, db *database.DB, clock fw.Clock) *Platform {
	return &Platform{wf: wf, db: db, clock: clock, done: map[string]bool{}, notBefore: map[string]time.Time{}}
}

func (p *Platform) rows(ctx context.Context) ([]jobrows.Job, error) {
	all, err := jobrows.Read(ctx, p.db.Pool(), false, func(target string) bool {
		return strings.HasSuffix(target, "/dispatch/"+workflow.EndpointName)
	})
	if err != nil {
		return nil, fmt.Errorf("workflowtest: %w", err)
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
	j := Job{ID: row.ID, Code: row.Code, TargetURL: row.TargetURL, MessageGroup: row.MessageGroup, ScheduledFor: row.ScheduledFor}
	var err error
	if j.Client, err = fw.ParseClientID(row.ClientCode); err != nil {
		return Job{}, fmt.Errorf("workflowtest: outbox row %s has invalid client: %w", row.ID, err)
	}
	if err := json.Unmarshal([]byte(row.Payload), &j.Delivery); err != nil {
		return Job{}, fmt.Errorf("workflowtest: outbox row %s payload: %w", row.ID, err)
	}
	return j, nil
}

// Jobs returns all unacknowledged workflow dispatch jobs currently in the outbox.
func (p *Platform) Jobs(ctx context.Context) ([]Job, error) {
	rows, err := p.rows(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]Job, 0, len(rows))
	for _, row := range rows {
		j, err := jobOf(row)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, nil
}

// DropJob marks a queued outbox job as lost (used in tests to verify Workflows.Repair).
func (p *Platform) DropJob(jobID string) { p.done[jobID] = true }

// DropAllPending marks all currently queued outbox jobs as lost (for testing Workflows.Repair).
func (p *Platform) DropAllPending(ctx context.Context) error {
	rows, err := p.rows(ctx)
	if err != nil {
		return err
	}
	for _, row := range rows {
		p.done[row.ID] = true
	}
	return nil
}

// Run delivers every due job (and any due jobs written during delivery) until none are due at
// p.clock.Now(). Returns the number of deliveries made.
func (p *Platform) Run(ctx context.Context) (int, error) {
	delivered := 0
	for range maxDeliveries {
		rows, err := p.rows(ctx)
		if err != nil {
			return delivered, err
		}
		row, ok := jobrows.Due(rows, p.clock.Now(), p.notBefore)
		if !ok {
			return delivered, nil
		}
		if err := p.deliverRow(ctx, row); err != nil {
			return delivered, err
		}
		delivered++
	}
	return delivered, errors.New("workflowtest: exceeded max deliveries (possible infinite loop)")
}

func (p *Platform) deliverRow(ctx context.Context, row jobrows.Job) error {
	j, err := jobOf(row)
	if err != nil {
		return err
	}
	cx := p.contextOf(row, j)
	disp, err := p.wf.Deliver(ctx, cx, j.Delivery)
	if err != nil {
		return err
	}
	if disp.RetryIn > 0 {
		p.notBefore[row.ID] = p.clock.Now().Add(disp.RetryIn)
		return nil
	}
	p.done[row.ID] = true
	delete(p.notBefore, row.ID)
	return nil
}

var testPrincipal = fw.MustPrincipalID(ServicePrincipal)

func (p *Platform) contextOf(row jobrows.Job, j Job) fw.Context {
	cx := fw.ServiceContextFor(j.Client, testPrincipal)
	if corr, err := fw.ParseCorrelationID(row.CorrelationID); err == nil {
		cx = cx.WithCorrelation(corr)
	}
	if cause, err := fw.ParseCausationID(row.ID); err == nil {
		cx = cx.WithCausation(cause)
	}
	if execID, err := fw.ParseExecutionID(row.ID); err == nil {
		cx = cx.WithExecution(execID)
	}
	if app, _, ok := strings.Cut(j.Code, ":"); ok {
		if code, err := fw.ParseApplicationCode(app); err == nil {
			cx = cx.WithApplication(code)
		}
	}
	return cx
}
