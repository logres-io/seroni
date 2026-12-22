package longrun

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
	"seroni.logres.io/go/trace"
	"seroni.logres.io/go/usecase"
)

// How long a delivery is put off (contract section 6.2).
const (
	// busyDelay is the wait when another delivery holds the run's lock.
	busyDelay = 2 * time.Second
	// unknownKindDelay is the wait when this process has no step function for the run's kind:
	// during a deployment another replica may have it.
	unknownKindDelay = 30 * time.Second
	// maxDelay is the longest a delivery is put off at once.
	maxDelay = 5 * time.Minute
	// maxBackoff is the longest wait before a failed step is tried again.
	maxBackoff = 5 * time.Minute
	// recordTimeout bounds the transaction that records a failed attempt, which runs on a context
	// the delivery's cancellation does not end.
	recordTimeout = 10 * time.Second
)

// Disposition is what to answer the platform for a delivery: acknowledge it (the zero value), or
// deliver it again after RetryIn without spending the job's retry budget.
type Disposition struct {
	// RetryIn is the wait before the job is delivered again; zero acknowledges the delivery.
	RetryIn time.Duration
}

func ack() Disposition { return Disposition{} }
func retryIn(d time.Duration) Disposition {
	return Disposition{RetryIn: min(max(d, time.Second), maxDelay)}
}

// Deliver runs what one dispatch job of a run asks for (contract section 6): the steps of the run,
// one after the other, each in its own transaction, until the run ends or the delivery has used
// longrun.delivery-budget and hands over to a follow-up job; or, for the deadline timer, the end of
// a run that is still unfinished. cx is the delivery's Context: the run is read for its client and
// no other.
//
// The receiving half (logres.ServeLongRuns) calls it from the handler of the named dispatch
// endpoint and answers Ack or Defer as the Disposition says. An error means the delivery could not
// be recorded (the database is unavailable): answer 503, and the platform delivers the job again.
// A step that fails is not an error here: it is recorded on the run and tried again by a follow-up
// job.
func (r *Runs) Deliver(ctx context.Context, cx fw.Context, d Delivery) (Disposition, error) {
	t, err := r.deliver(ctx, cx, d)
	return t.answer, err
}

// deliver is [Runs.Deliver] with the last turn of the delivery, which says what it came to. The
// repair loop delivers a deadline through it and reads whether that ended the run.
func (r *Runs) deliver(ctx context.Context, cx fw.Context, d Delivery) (turn, error) {
	if cx.IsZero() {
		return turn{}, fw.ErrZeroContext
	}
	if d.Run == "" {
		r.log.WarnContext(ctx, "long run: a delivery names no run; acknowledged")
		return turn{answer: ack()}, nil
	}
	span := trace.SpanFromContext(ctx)
	span.SetAttr(trace.String("fw.longrun.id", d.Run))
	began := r.clock.Now()
	for {
		t, err := r.turn(ctx, cx, d, began)
		if err != nil {
			return turn{}, err
		}
		if t.kind != "" {
			span.SetAttr(trace.String("fw.longrun.kind", t.kind), trace.String("fw.longrun.state", string(t.state)))
		}
		if !t.again {
			return t, nil
		}
	}
}

// turn is what one transaction of a delivery came to.
type turn struct {
	// again says the delivery goes on with another transaction.
	again  bool
	answer Disposition
	kind   string
	state  State
	// ended says this turn ended the run: it made the terminal transition and wrote its event.
	ended bool
}

// turn is one transaction of a delivery: the lock, the record, one decision or one step.
func (r *Runs) turn(ctx context.Context, cx fw.Context, d Delivery, began time.Time) (turn, error) {
	// a step is handed this transaction and may join a use case to it: begun through dbtx.Own, its
	// commit runs those use cases' after-commit functions and a rollback drops them
	tx, err := dbtx.Own(r.db.Pool()).Begin(ctx)
	if err != nil {
		return turn{}, err
	}
	// a rollback after a commit does nothing
	defer func() { _ = tx.Rollback(context.WithoutCancel(ctx)) }()

	var locked bool
	if err := tx.QueryRow(ctx, lockRun, d.Run).Scan(&locked); err != nil {
		return turn{}, err
	}
	if !locked {
		return turn{answer: retryIn(busyDelay)}, nil
	}
	rec, err := readRecord(ctx, tx, d.Run, cx.Client())
	if err != nil {
		return turn{}, err
	}
	if rec == nil {
		r.log.WarnContext(ctx, "long run: a delivery names a run this client does not have; acknowledged", "run", d.Run)
		return turn{answer: ack()}, nil
	}
	here := turn{kind: rec.kind, state: rec.state}
	if rec.state.Terminal() {
		return here, nil
	}
	now := r.clock.Now()
	if d.Deadline {
		if now.Before(rec.deadlineAt) {
			here.answer = retryIn(rec.deadlineAt.Sub(now))
			return here, nil
		}
		return r.end(ctx, cx, tx, rec, Failed, CodeTimedOut, timedOutMessage, 0, now)
	}
	switch {
	case d.Seq < rec.dispatchSeq:
		// superseded by a hand-over: a duplicate, or a redelivery after a lost response
		return here, nil
	case d.Seq > rec.dispatchSeq:
		r.log.ErrorContext(ctx, "long run: a job is numbered above its record; acknowledged", "run", rec.id, "seq", d.Seq, "record_seq", rec.dispatchSeq)
		return here, nil
	case rec.cancelAt != nil:
		return r.end(ctx, cx, tx, rec, Cancelled, "", "", 0, now)
	case !now.Before(rec.deadlineAt):
		return r.end(ctx, cx, tx, rec, Failed, CodeTimedOut, timedOutMessage, 0, now)
	case rec.nextAttemptAt != nil && now.Before(*rec.nextAttemptAt):
		here.answer = retryIn(rec.nextAttemptAt.Sub(now))
		return here, nil
	}
	w := r.work(rec.kind)
	if w == nil {
		r.log.WarnContext(ctx, "long run: this process has no step function for the run's kind; deferred", "run", rec.id, "kind", rec.kind)
		here.answer = retryIn(unknownKindDelay)
		return here, nil
	}
	if rec.state == Queued {
		if err := one(tx.Exec(ctx, markRunning, rec.id, rec.client, now)); err != nil {
			return turn{}, err
		}
		rec.state = Running
		if err := r.push(ctx, cx, tx, rec, now, true); err != nil {
			return turn{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return turn{}, err
		}
		r.started.With(rec.kind).Inc()
		return turn{again: true, kind: rec.kind, state: Running}, nil
	}
	return r.step(ctx, cx, tx, rec, w, began)
}

const timedOutMessage = "This took longer than it is allowed to and was stopped."

// step runs one step of a run in tx and writes what it decided.
func (r *Runs) step(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *record, w *work, began time.Time) (turn, error) {
	span := trace.SpanFromContext(ctx)
	stepBegan := r.clock.Now()
	out, err := safely(ctx, cx, w, stepInput{rec: rec, tx: dbtx.New(tx)})
	now := r.clock.Now()
	r.stepTime.With(rec.kind).Record(now.Sub(stepBegan))
	if err != nil {
		// what the step wrote is undone before the failure is recorded
		_ = tx.Rollback(context.WithoutCancel(ctx))
		span.Event("step", trace.Int("number", int64(rec.steps)), trace.String("outcome", "error"))
		r.stepped.With(rec.kind, "error").Inc()
		return r.failed(ctx, cx, rec, err)
	}
	here := turn{kind: rec.kind, state: Running}
	switch out.kind {
	case outcomeDone:
		var store, key, contentType, name *string
		var size *int64
		if o := out.object; o != nil {
			store, key, size = &o.Store, &o.Key, &o.Bytes
			contentType, name = optional(o.ContentType), optional(o.FileName)
		}
		if err := one(tx.Exec(ctx, saveSuccess, rec.id, rec.client, rec.steps, rec.dispatchSeq,
			out.result, store, key, contentType, name, size, now)); err != nil {
			return turn{}, err
		}
		rec.state, rec.steps = Succeeded, rec.steps+1
		if rec.total > 0 {
			rec.done = rec.total // a run that succeeded is whole
		}
		if err := r.finish(ctx, cx, tx, rec, "", now); err != nil {
			return turn{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return turn{}, err
		}
		span.Event("step", trace.Int("number", int64(rec.steps-1)), trace.String("outcome", "succeeded"))
		r.stepped.With(rec.kind, "succeeded").Inc()
		r.ended(ctx, rec, "", now)
		here.state, here.ended = Succeeded, true
		return here, nil
	case outcomeFail:
		t, err := r.end(ctx, cx, tx, rec, Failed, out.code, out.message, 1, now)
		if err == nil {
			span.Event("step", trace.Int("number", int64(rec.steps-1)), trace.String("outcome", "failed"))
			r.stepped.With(rec.kind, "failed").Inc()
		}
		return t, err
	case outcomeContinue:
	}
	// more to do: save the checkpoint, and hand over when the delivery has gone on long enough
	handOver := now.Sub(began) >= r.budget
	seq := rec.dispatchSeq
	if handOver {
		seq++
		job, err := r.workJob(rec.kind, rec.id, seq, time.Time{})
		if err != nil {
			return turn{}, err
		}
		if err := r.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
			return turn{}, err
		}
	}
	if err := one(tx.Exec(ctx, saveCheckpoint, rec.id, rec.client, rec.steps, rec.dispatchSeq,
		out.checkpoint, out.progress.Done, out.progress.Total, out.detail, seq, now)); err != nil {
		return turn{}, err
	}
	rec.steps, rec.done, rec.total = rec.steps+1, out.progress.Done, out.progress.Total
	if err := r.push(ctx, cx, tx, rec, now, false); err != nil {
		return turn{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return turn{}, err
	}
	span.Event("step", trace.Int("number", int64(rec.steps-1)), trace.String("outcome", "continued"))
	r.stepped.With(rec.kind, "continued").Inc()
	if handOver {
		r.log.DebugContext(ctx, "long run handed over to a follow-up job", "run", rec.id, "kind", rec.kind, "steps", rec.steps, "seq", seq)
		return here, nil
	}
	here.again = true
	return here, nil
}

// end makes a run FAILED or CANCELLED in tx and commits. stepsTaken is 1 when a step decided it. It
// is the one way a run ends without a result: a worker's delivery, the deadline timer and the repair
// loop all come through it.
func (r *Runs) end(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *record, state State, code, message string, stepsTaken int, now time.Time) (turn, error) {
	if err := one(tx.Exec(ctx, saveEnd, rec.id, rec.client, rec.steps, rec.dispatchSeq,
		string(state), optional(code), optional(message), stepsTaken, now)); err != nil {
		return turn{}, err
	}
	rec.state, rec.steps = state, rec.steps+stepsTaken
	if err := r.finish(ctx, cx, tx, rec, code, now); err != nil {
		return turn{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return turn{}, err
	}
	r.ended(ctx, rec, code, now)
	return turn{kind: rec.kind, state: state, ended: true}, nil
}

// finish writes, in the transaction whose guarded update just ended a run, what every ending
// writes: the push of the change of state and the run's end event (contract section 10a). The
// guarded update changed exactly one row, so a run has one ending and one event.
func (r *Runs) finish(ctx context.Context, cx fw.Context, tx pgx.Tx, rec *record, code string, now time.Time) error {
	if err := r.push(ctx, cx, tx, rec, now, true); err != nil {
		return err
	}
	return r.emitEnded(ctx, cx, tx, rec, code, now)
}

// failed records a failed attempt of a step, in a transaction of its own that the delivery's
// cancellation does not end (contract section 7): a retry by a follow-up job after a backoff, or
// the end of the run when the kind's attempts are used up. A stored value that cannot be used and an
// outcome a step may not return end the run at once.
func (r *Runs) failed(ctx context.Context, cx fw.Context, rec *record, cause error) (turn, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), recordTimeout)
	defer cancel()
	attempts := DefaultStepAttempts
	if w := r.work(rec.kind); w != nil {
		attempts = w.spec.attempts
	}
	code := ""
	if fe, ok := errors.AsType[*fatalError](cause); ok {
		code = fe.code
	} else if rec.stepFailures+1 >= attempts {
		code = CodeStepFailed
	}
	tx, err := r.db.Pool().Begin(ctx)
	if err != nil {
		return turn{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var locked bool
	if err := tx.QueryRow(ctx, lockRun, rec.id).Scan(&locked); err != nil {
		return turn{}, err
	}
	if !locked {
		// another delivery of the same job took the step up in the meantime: it decides
		return turn{kind: rec.kind, state: rec.state}, nil
	}
	now := r.clock.Now()
	attrs := append([]any{
		slog.String("run", rec.id), slog.String("kind", rec.kind), slog.Int("step", rec.steps),
		slog.Int("attempt", rec.stepFailures+1),
	}, errlog.Args(cause)...)

	if code != "" {
		tag, err := tx.Exec(ctx, saveEnd, rec.id, rec.client, rec.steps, rec.dispatchSeq,
			string(Failed), code, stepFailedMessage, 0, now)
		if err != nil {
			return turn{}, err
		}
		if tag.RowsAffected() == 0 {
			// the run moved on under another delivery: nothing to record
			return turn{kind: rec.kind, state: rec.state}, nil
		}
		rec.state = Failed
		if err := r.finish(ctx, cx, tx, rec, code, now); err != nil {
			return turn{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return turn{}, err
		}
		r.log.ErrorContext(ctx, "long run: a step failed and the run is failed", attrs...)
		r.ended(ctx, rec, code, now)
		return turn{kind: rec.kind, state: Failed, ended: true}, nil
	}

	wait := backoffFor(r.backoff, rec.stepFailures)
	next := now.Add(wait)
	tag, err := tx.Exec(ctx, saveRetry, rec.id, rec.client, rec.steps, rec.dispatchSeq, next, now)
	if err != nil {
		return turn{}, err
	}
	if tag.RowsAffected() == 0 {
		return turn{kind: rec.kind, state: rec.state}, nil
	}
	job, err := r.workJob(rec.kind, rec.id, rec.dispatchSeq+1, next)
	if err != nil {
		return turn{}, err
	}
	if err := r.outbox.WriteDispatchJobs(ctx, dbtx.New(tx), cx, []usecase.DispatchJob{job}); err != nil {
		return turn{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return turn{}, err
	}
	r.log.WarnContext(ctx, "long run: a step failed and is tried again", append(attrs, slog.Duration("retry_in", wait))...)
	return turn{kind: rec.kind, state: Running}, nil
}

const stepFailedMessage = "This could not be completed. Try again, and contact support if it keeps failing."

// backoffFor is the wait before attempt failures+2 of a step: base doubled per failure in a row.
func backoffFor(base time.Duration, failures int) time.Duration {
	wait := base
	for range failures {
		wait *= 2
		if wait >= maxBackoff {
			return maxBackoff
		}
	}
	return min(wait, maxBackoff)
}

// safely runs a step function and turns a panic into an error.
func safely(ctx context.Context, cx fw.Context, w *work, in stepInput) (out stepOutput, err error) {
	defer func() {
		if p := recover(); p != nil {
			err = fmt.Errorf("the step %w", errlog.Recovered(p))
		}
	}()
	return w.run(ctx, cx, in)
}

// ended logs the end of a run and counts it.
func (r *Runs) ended(ctx context.Context, rec *record, code string, now time.Time) {
	attrs := []any{
		slog.String("run", rec.id), slog.String("kind", rec.kind), slog.String("state", string(rec.state)),
		slog.Int("steps", rec.steps), slog.Int64("took_ms", now.Sub(rec.createdAt).Milliseconds()),
	}
	if code != "" {
		attrs = append(attrs, slog.String("error_code", code))
	}
	r.log.InfoContext(ctx, "long run finished", attrs...)
	r.finished.With(rec.kind, string(rec.state)).Inc()
}

// one checks that a guarded update changed exactly one row. None means the record is not as this
// transaction read it under the run's lock, which is a bug: the delivery fails and is repeated.
func one(tag interface{ RowsAffected() int64 }, err error) error {
	if err != nil {
		return err
	}
	if n := tag.RowsAffected(); n != 1 {
		return fmt.Errorf("longrun: a guarded update of a run changed %d rows, expected 1", n)
	}
	return nil
}

func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
