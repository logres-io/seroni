package workflow

import (
	"context"
	"encoding/json/v2"
	"log/slog"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/jobrows"
	"seroni.logres.io/go/trace"
)

// Local driver constants ([WithLocalDelivery], docs/contracts/workflows.md section 7).
const (
	LocalLoopName      = "workflows-local"
	LocalTarget        = "http://workflows.invalid/dispatch/" + EndpointName
	LocalPrincipal     = "svc_workflow_local"
	LocalPollInterval  = 250 * time.Millisecond
	localMaxDeliveries = 1000
	outboxHandled      = 1
)

const markOutboxHandledSQL = `UPDATE outbox_messages SET status = $2, updated_at = $3 WHERE id = $1 AND status = 0`

var localPrincipal = fw.MustPrincipalID(LocalPrincipal)

type localDriver struct {
	wf        *Workflows
	app       fw.ApplicationCode
	notBefore map[string]time.Time
}

func (w *Workflows) serveLocally(ctx context.Context, b *fw.Boot) {
	l := &localDriver{wf: w, notBefore: map[string]time.Time{}}
	if app, err := fw.ParseApplicationCode(b.AppName()); err == nil {
		l.app = app
	}
	w.mu.Lock()
	w.application, w.target = b.AppName(), LocalTarget
	w.mu.Unlock()
	w.log.InfoContext(ctx, "workflows are delivered in this process by the local driver (workflow.WithLocalDelivery); in production the platform delivers them",
		slog.String("environment", b.Environment()))
	b.Loop(LocalLoopName, background.Options{Interval: LocalPollInterval}, func(ctx context.Context, _ background.Tick) error {
		return l.poll(ctx)
	})
}

func (l *localDriver) poll(ctx context.Context) error {
	w := l.wf
	for n := 0; n < localMaxDeliveries && ctx.Err() == nil; n++ {
		jobs, err := jobrows.Read(ctx, w.db.Pool(), true, func(target string) bool { return target == LocalTarget })
		if err != nil {
			return err
		}
		job, ok := jobrows.Due(jobs, w.clock.Now(), l.notBefore)
		if !ok {
			l.forget(jobs)
			return nil
		}
		if err := l.deliver(ctx, job); err != nil {
			return err
		}
	}
	return nil
}

func (l *localDriver) forget(pending []jobrows.Job) {
	if len(l.notBefore) == 0 {
		return
	}
	still := make(map[string]bool, len(pending))
	for _, j := range pending {
		still[j.ID] = true
	}
	for id := range l.notBefore {
		if !still[id] {
			delete(l.notBefore, id)
		}
	}
}

func (l *localDriver) deliver(ctx context.Context, job jobrows.Job) error {
	w := l.wf
	cx, d, err := l.decode(job)
	if err != nil {
		w.log.ErrorContext(ctx, "workflow: local driver cannot read job row; skipped", slog.String("job", job.ID), slog.String("error", err.Error()))
		return l.handled(ctx, job)
	}
	ctx, span := trace.StartKind(fw.WithLogContext(ctx, cx), trace.Consumer, "dispatch "+EndpointName+" local",
		trace.String("fw.dispatch.job_id", job.ID), trace.String("fw.dispatch.event_type", job.Code))
	defer span.End()
	out, err := w.Deliver(ctx, cx, d)
	if err != nil {
		span.Fail(err)
		return err
	}
	if out.RetryIn > 0 {
		l.notBefore[job.ID] = w.clock.Now().Add(out.RetryIn)
		return nil
	}
	return l.handled(ctx, job)
}

func (l *localDriver) decode(job jobrows.Job) (fw.Context, Delivery, error) {
	client, err := fw.ParseClientID(job.ClientCode)
	if err != nil {
		return fw.Context{}, Delivery{}, err
	}
	correlation, err := fw.ParseCorrelationID(job.CorrelationID)
	if err != nil {
		return fw.Context{}, Delivery{}, err
	}
	cause, err := fw.ParseCausationID(job.ID)
	if err != nil {
		return fw.Context{}, Delivery{}, err
	}
	execution, err := fw.ParseExecutionID(job.ID)
	if err != nil {
		return fw.Context{}, Delivery{}, err
	}
	var d Delivery
	if err := json.Unmarshal([]byte(job.Payload), &d); err != nil {
		return fw.Context{}, Delivery{}, err
	}
	cx := fw.ServiceContextFor(client, localPrincipal).
		WithCorrelation(correlation).WithCausation(cause).WithExecution(execution)
	if !l.app.IsZero() {
		cx = cx.WithApplication(l.app)
	}
	return cx, d, nil
}

func (l *localDriver) handled(ctx context.Context, job jobrows.Job) error {
	_, err := l.wf.db.Pool().Exec(ctx, markOutboxHandledSQL, job.ID, int16(outboxHandled), l.wf.clock.Now())
	return err
}
