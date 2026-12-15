package longrun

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

// The local driver ([WithLocalDelivery], contract section 6a).
const (
	// LocalLoopName is the name of the loop that delivers the runs' jobs in process (health check
	// background:long-runs-local). It exists only in a module built with [WithLocalDelivery].
	LocalLoopName = "long-runs-local"
	// LocalTarget is the target written on the jobs of a module that delivers them itself. Its host
	// can never be resolved (RFC 2606), so a platform that is later pointed at the same outbox
	// cannot deliver these rows anywhere.
	LocalTarget = "http://long-runs.invalid/dispatch/" + EndpointName
	// LocalPrincipal is the principal the local deliveries run as: the stand-in for the
	// application's service account.
	LocalPrincipal = "svc_longrun_local"
	// LocalPollInterval is how often the local driver looks for jobs that are due.
	LocalPollInterval = 250 * time.Millisecond

	// localMaxDeliveries bounds one poll, so that a run that never comes to rest cannot keep the
	// loop from being stopped.
	localMaxDeliveries = 1000
	// outboxHandled is the status the platform's outbox processor gives a row it has sent.
	outboxHandled = 1
)

const markHandled = "UPDATE outbox_messages SET status = $2, updated_at = $3 WHERE id = $1 AND status = 0"

var localPrincipal = fw.MustPrincipalID(LocalPrincipal)

// localDriver delivers the runs' dispatch jobs in this process. It is made only by serveLocally,
// which Build calls only after it has checked that APP_ENV is local or test.
type localDriver struct {
	runs *Runs
	app  fw.ApplicationCode
	// notBefore are the jobs a delivery put off and when they are due again. Only the loop's
	// goroutine reads and writes it. It is not kept across a restart: a job that was put off is
	// simply delivered again, and put off again if it is still too early.
	notBefore map[string]time.Time
}

// serveLocally makes the module its own deliverer: the jobs name [LocalTarget], and a loop
// delivers them. Build calls it for a module built with [WithLocalDelivery], after the check that
// APP_ENV is local or test.
func (r *Runs) serveLocally(ctx context.Context, b *fw.Boot) {
	l := &localDriver{runs: r, notBefore: map[string]time.Time{}}
	// an application's name is an application code: both match [a-z][a-z0-9-]*
	if app, err := fw.ParseApplicationCode(b.AppName()); err == nil {
		l.app = app
	}
	r.mu.Lock()
	r.application, r.target = b.AppName(), LocalTarget
	r.mu.Unlock()
	r.log.InfoContext(ctx, "long runs are delivered in this process by the local driver (longrun.WithLocalDelivery): one job at a time, picked up at the next poll; in production the platform delivers them",
		slog.String("environment", b.Environment()))
	b.Loop(LocalLoopName, background.Options{Interval: LocalPollInterval}, func(ctx context.Context, _ background.Tick) error {
		return l.poll(ctx)
	})
}

// poll delivers every job that is due by the application's clock, in the order written, and the
// jobs those deliveries write, until none is due. A delivery that fails (the database is
// unavailable: a 503 to the platform) ends the poll, and its job is delivered again at the next.
func (l *localDriver) poll(ctx context.Context) error {
	r := l.runs
	for n := 0; n < localMaxDeliveries && ctx.Err() == nil; n++ {
		jobs, err := jobrows.Read(ctx, r.db.Pool(), true, func(target string) bool { return target == LocalTarget })
		if err != nil {
			return err
		}
		job, ok := jobrows.Due(jobs, r.clock.Now(), l.notBefore)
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

// forget drops the waits of jobs that are no longer pending.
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

// deliver gives one job to [Runs.Deliver] with the Context a platform delivery would have (the
// job's client and correlation id, a service principal, the job as the cause) and does what the
// answer says: an acknowledged job's row is marked handled, a deferred one waits.
func (l *localDriver) deliver(ctx context.Context, job jobrows.Job) error {
	r := l.runs
	cx, d, err := l.decode(job)
	if err != nil {
		// not a row this module wrote: handled, so that it does not hold up the others
		r.log.ErrorContext(ctx, "long run: the local driver cannot read a job row; skipped", slog.String("job", job.ID), slog.String("error", err.Error()))
		return l.handled(ctx, job)
	}
	ctx, span := trace.StartKind(fw.WithLogContext(ctx, cx), trace.Consumer, "dispatch "+EndpointName+" local",
		trace.String("fw.dispatch.job_id", job.ID), trace.String("fw.dispatch.event_type", job.Code))
	defer span.End()
	out, err := r.Deliver(ctx, cx, d)
	if err != nil {
		span.Fail(err)
		return err
	}
	if out.RetryIn > 0 {
		l.notBefore[job.ID] = r.clock.Now().Add(out.RetryIn)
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
	cx, err := fw.NewContext(client, correlation)
	if err != nil {
		return fw.Context{}, Delivery{}, err
	}
	cx = cx.WithPrincipalOfKind(localPrincipal, fw.PrincipalService).WithCausation(cause).WithExecution(execution)
	if !l.app.IsZero() {
		cx = cx.WithApplication(l.app)
	}
	return cx, d, nil
}

// handled marks a job's outbox row as the platform's outbox processor marks a row it has sent, so
// the job is not delivered again, in this process or after a restart.
func (l *localDriver) handled(ctx context.Context, job jobrows.Job) error {
	delete(l.notBefore, job.ID)
	_, err := l.runs.db.Pool().Exec(ctx, markHandled, job.ID, outboxHandled, l.runs.clock.Now())
	return err
}
