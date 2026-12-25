package clientlifecycle

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/trace"
	"seroni.logres.io/go/usecase"
)

// Disposition is what to answer the platform for a delivery to the module's endpoint: acknowledge
// it (the zero value), or deliver it again after RetryIn.
type Disposition struct {
	RetryIn time.Duration
}

// retryLater is the wait after the platform could not be reached or the database failed.
const retryLater = time.Minute

func errorType(err error) string { return fmt.Sprintf("%T", err) }

// apply reads nothing: it applies one answer of the platform to a client's row (contract section
// 4.2) with the use case apply-platform-state, or, when the answer changes no state, records what
// the platform said. base is the Context the work runs in; the use case runs for the client.
func (r *Registry) apply(ctx context.Context, base fw.Context, client fw.ClientID, a PlatformState, found bool, cause string) (bool, error) {
	cx := base.ForClient(client)
	span := trace.SpanFromContext(ctx)
	span.SetAttr(trace.String("fw.client.transition", cause))
	cmd := command{Client: client, Answer: a, Found: found, Adopt: r.adopt && !r.filled.Load()}
	committed, err := r.uc.apply.Run(ctx, cx, cmd)
	if e, ok := usecase.AsError(err); ok && e.Code() == "UNIQUE_VIOLATION" {
		// another replica (or the fill and an announcement) wrote the client's first row at the
		// same time: the answer is applied again to the row it wrote
		committed, err = r.uc.apply.Run(ctx, cx, cmd)
	}
	if err != nil {
		r.transitions.With("unknown", "failed").Inc()
		return false, err
	}
	r.forget(client)
	if ev, ok := committed.Event(); ok {
		r.changed(ctx, client, ev.From, ev.State, cause)
		if ev.State == Suspended && ev.From == Active && !found {
			r.log.ErrorContext(ctx, "client lifecycle: the platform no longer knows a client that was not offboarded; it is held until an operator decides",
				"client", client.String(), "failure_code", FailureGoneWithoutOffboarding)
		}
		return true, nil
	}
	switch committed.NoChangeReason() {
	case FailureIdentifierReused:
		r.log.ErrorContext(ctx, "client lifecycle: the platform gives a known client code to another client; refused",
			"client", client.String(), "failure_code", FailureIdentifierReused)
		return false, nil
	case "platform columns":
		return false, r.recordPlatform(ctx, client, a, found)
	}
	return false, nil
}

// recordPlatform writes what the platform said on a row whose state it does not change.
func (r *Registry) recordPlatform(ctx context.Context, client fw.ClientID, a PlatformState, found bool) error {
	for range 3 {
		c, version, ok, err := readRow(ctx, r.db.Pool(), client, false)
		if err != nil || !ok {
			return err
		}
		now := r.clock.Now()
		before := c.PlatformStatus
		takePlatform(&c, a, found, now)
		if !found && before != PlatformGone && c.State != Purged && c.State != Purging && c.State != Offboarding {
			c.FailureCode, c.FailureAt = FailureGoneWithoutOffboarding, now
			r.log.ErrorContext(ctx, "client lifecycle: the platform no longer knows a client that was not offboarded; it is held until an operator decides",
				"client", client.String(), "failure_code", FailureGoneWithoutOffboarding)
		}
		c.UpdatedAt = now
		done, err := rewrite(ctx, r.db.Pool(), c, version)
		if err != nil {
			return err
		}
		if done {
			r.forget(client)
			return nil
		}
	}
	return errors.New("clientlifecycle: the client's row kept changing while what the platform said was recorded")
}

// changed logs and counts a transition.
func (r *Registry) changed(ctx context.Context, client fw.ClientID, from, to State, cause string) {
	if from == to {
		return
	}
	trace.SpanFromContext(ctx).SetAttr(trace.String("fw.client.state", string(to)))
	r.log.InfoContext(ctx, "client state changed", "client", client.String(), "from", string(from), "to", string(to), "cause", cause)
	r.transitions.With(string(to), "done").Inc()
}

// Announced handles the platform's announcement that a client's answer changed (contract section
// 4.2): the payload is a hint, so the module reads the platform's state for the client named and
// applies it. base is the delivery's Context (the application's service principal, no client).
// logres.ServeClientLifecycle calls it.
func (r *Registry) Announced(ctx context.Context, base fw.Context, platformID string) (Disposition, error) {
	source, _, _ := r.platform()
	if source == nil {
		return Disposition{}, ErrNoSource
	}
	a, found, err := source.One(ctx, platformID)
	if err != nil {
		r.log.WarnContext(ctx, "client lifecycle: the platform could not be asked about an announced client; deferred", "platform_id", platformID, "error_type", errorType(err))
		return Disposition{RetryIn: retryLater}, nil
	}
	client := a.Client
	if !found {
		var code string
		err := r.db.Pool().QueryRow(ctx, "SELECT client_id FROM fw_clients WHERE platform_id = $1 ORDER BY client_id LIMIT 1", platformID).Scan(&code)
		if errors.Is(err, pgx.ErrNoRows) {
			return Disposition{}, nil // a client this application never had
		}
		if err != nil {
			return Disposition{}, err
		}
		if client, err = fw.ParseClientID(code); err != nil {
			return Disposition{}, err
		}
	}
	if _, err := r.apply(ctx, base, client, a, found, "announcement"); err != nil {
		if _, ok := usecase.AsError(err); ok {
			r.log.WarnContext(ctx, "client lifecycle: an announced change was refused", append([]any{"client", client.String()}, errlog.Args(err)...)...)
			return Disposition{RetryIn: retryLater}, nil
		}
		return Disposition{}, err
	}
	return Disposition{}, nil
}

// Deliver handles one of the module's own jobs on its endpoint: the purge timer, the clean-up of a
// cancelled offboarding's export, and the report of a purge. cx is the delivery's Context: the
// job's client and the application's service principal.
func (r *Registry) Deliver(ctx context.Context, cx fw.Context, j Job) (Disposition, error) {
	switch j.Kind {
	case JobPurge:
		err := r.startPurge(ctx, cx, cx.Client(), j.OffboardingID, "timer", "")
		if errors.Is(err, errBusy) || isUnavailable(err) {
			return Disposition{RetryIn: retryLater}, nil
		}
		return Disposition{}, err
	case JobCleanup:
		if err := r.cleanup(ctx, cx.Client()); err != nil {
			r.log.WarnContext(ctx, "client lifecycle: the export of a cancelled offboarding could not be deleted yet", append([]any{"client", cx.Client().String()}, errlog.Args(err)...)...)
			return Disposition{RetryIn: retryLater}, nil
		}
		return Disposition{}, nil
	case JobReport:
		if err := r.report(ctx, j.ProofID); err != nil {
			r.log.WarnContext(ctx, "client lifecycle: the report of a purge did not reach the platform; it is repeated", append([]any{"client", cx.Client().String()}, errlog.Args(err)...)...)
			return Disposition{RetryIn: retryLater}, nil
		}
		return Disposition{}, nil
	}
	r.log.WarnContext(ctx, "client lifecycle: a job of an unknown kind; acknowledged", "kind", j.Kind)
	return Disposition{}, nil
}

// unavailableError marks a call to the platform that failed: the caller retries later.
type unavailableError struct{ cause error }

func (e *unavailableError) Error() string {
	return "the platform could not be reached: " + e.cause.Error()
}
func (e *unavailableError) Unwrap() error { return e.cause }

func isUnavailable(err error) bool {
	_, ok := errors.AsType[*unavailableError](err)
	return ok
}

// startPurge starts the purge of an offboarding (contract section 9.4): from the timer, the
// reconcile's repair or an operator. It decides from the row as it finds it; when the purge may
// start it claims the offboarding on the platform first, and only an accepted claim writes PURGING.
// forcedBy is the operator who starts it; "" for the timer and the reconcile.
func (r *Registry) startPurge(ctx context.Context, base fw.Context, client fw.ClientID, offboardingID, cause, forcedBy string) error {
	c, version, found, err := readRow(ctx, r.db.Pool(), client, false)
	if err != nil || !found {
		return err
	}
	if c.State != Offboarding || (offboardingID != "" && c.OffboardingID != offboardingID) {
		return nil
	}
	if c.RunID != "" {
		return errBusy
	}
	now := r.clock.Now()
	if forcedBy == "" && c.PurgeAt.After(now) {
		return nil
	}
	if r.waitsForConfirmation(c) {
		// an operator of the application confirms the date
		if c.FailureCode != FailureDateTooNear {
			c.FailureCode, c.FailureAt, c.UpdatedAt = FailureDateTooNear, now, now
			if _, err := rewrite(ctx, r.db.Pool(), c, version); err != nil {
				return err
			}
			r.forget(client)
			r.log.ErrorContext(ctx, "client lifecycle: the purge is due and nobody has confirmed its near date; it waits for an operator",
				"client", client.String(), "failure_code", FailureDateTooNear)
		}
		return nil
	}
	if c.ExportedAt.IsZero() && c.PurgeForcedBy == "" {
		if c.FailureCode != FailureExportNotDone {
			c.FailureCode, c.FailureAt, c.UpdatedAt = FailureExportNotDone, now, now
			if _, err := rewrite(ctx, r.db.Pool(), c, version); err != nil {
				return err
			}
			r.forget(client)
			r.log.ErrorContext(ctx, "client lifecycle: the purge is due and the offboarding export has not succeeded; it waits for an operator",
				"client", client.String(), "failure_code", FailureExportNotDone)
		}
		return nil
	}
	source, _, _ := r.platform()
	if source == nil {
		return ErrNoSource
	}
	answer, err := source.Claim(ctx, c.OffboardingID)
	if err != nil {
		return &unavailableError{cause: err}
	}
	if answer != ClaimAccepted {
		r.log.WarnContext(ctx, "client lifecycle: the platform refused the claim of an offboarding; the purge does not start",
			"client", client.String(), "answer", string(answer), "failure_code", FailureClaimRefused)
		c.FailureCode, c.FailureAt, c.UpdatedAt = FailureClaimRefused, now, now
		if _, err := rewrite(ctx, r.db.Pool(), c, version); err != nil {
			return err
		}
		r.forget(client)
		if c.PlatformID != "" {
			if a, ok, err := source.One(ctx, c.PlatformID); err == nil {
				_, err = r.apply(ctx, base, client, a, ok, "claim")
				return err
			}
		}
		return nil
	}
	committed, err := r.uc.startPurge.Run(ctx, base.ForClient(client), command{Client: client, Offboarding: c.OffboardingID, Operator: forcedBy})
	if err != nil {
		return err
	}
	r.forget(client)
	if committed.Changed() {
		r.changed(ctx, client, Offboarding, Purging, cause)
	}
	return nil
}

// cleanup deletes the exports of a client whose offboarding was cancelled.
func (r *Registry) cleanup(ctx context.Context, client fw.ClientID) error {
	if r.exportStore == "" {
		return nil
	}
	c, found, err := r.State(ctx, client)
	if err != nil {
		return err
	}
	if found && c.State == Offboarding {
		return nil // offboarding again: its export is wanted
	}
	after := ""
	for {
		_, next, err := r.deletePrefixPage(ctx, purgePrefix{store: r.exportStore, of: r.exportPrefix}, client, after)
		if err != nil {
			return err
		}
		if next == "" {
			return nil
		}
		after = next
	}
}

// report tells the platform a purge is complete, and records when the platform recorded it.
func (r *Registry) report(ctx context.Context, proofID string) error {
	p, err := scanProof(r.db.Pool().QueryRow(ctx, "SELECT "+proofColumns+" FROM fw_client_purges WHERE id = $1", proofID))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if !p.ReportedAt.IsZero() {
		return nil
	}
	source, _, _ := r.platform()
	if source == nil {
		return ErrNoSource
	}
	at, err := source.Report(ctx, p.OffboardingID, Proof{
		PurgeStartedAt: p.PurgeStartedAt, KeyDestroyedAt: p.KeyDestroyedAt, PurgedAt: p.PurgedAt, NoCopyAfter: p.NoCopyAfter,
	})
	if err != nil {
		return err
	}
	if at.IsZero() {
		at = r.clock.Now()
	}
	_, err = r.db.Pool().Exec(ctx, "UPDATE fw_client_purges SET reported_at = $2 WHERE id = $1 AND reported_at IS NULL", proofID, at)
	if err == nil {
		r.log.InfoContext(ctx, "client lifecycle: the purge was reported to the platform", "client", p.Client, "proof", p.ID)
	}
	return err
}
