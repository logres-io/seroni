package clientlifecycle

import (
	"context"
	"errors"
	"fmt"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/internal/dbtx"
)

// startStatic writes and onboards the clients named in code ([Static]), at start-up (contract
// section 4.5): each is an ACTIVE answer applied by the use case an announcement runs; its
// onboarding hooks run in process, a step per transaction, and the client is ACTIVE when they are
// done. A client already onboarded is left as it is.
func (r *Registry) startStatic(ctx context.Context) error {
	r.seal()
	for _, client := range r.static {
		if err := r.onboardStatic(ctx, client); err != nil {
			return fmt.Errorf("clientlifecycle: onboard the client %s named in code: %w", client, err)
		}
	}
	r.filled.Store(true)
	return r.measure(ctx)
}

func (r *Registry) onboardStatic(ctx context.Context, client fw.ClientID) error {
	cx := base().ForClient(client)
	now := r.clock.Now()
	answer := PlatformState{Client: client, Status: PlatformActive, Enabled: true, EntitledAt: now, Revision: 1}
	if _, err := r.uc.apply.Run(ctx, cx, command{Client: client, Answer: answer, Found: true, Static: true}); err != nil {
		return err
	}
	row, _, found, err := readRow(ctx, r.db.Pool(), client, false)
	if err != nil {
		return err
	}
	if !found || !row.OnboardedAt.IsZero() {
		return nil
	}
	for _, h := range r.hooksAt(pointOnboard) {
		if err := r.runInProcess(ctx, cx, h); err != nil {
			return err
		}
	}
	committed, err := r.uc.finish.Run(ctx, cx, command{Client: client, Transition: transitionOnboard, Static: true})
	if err != nil {
		return err
	}
	r.forget(client)
	if ev, ok := committed.Event(); ok {
		r.changed(ctx, client, Onboarding, ev.State, "static")
	}
	return nil
}

// maxStaticSteps bounds the steps of one hook run in process.
const maxStaticSteps = 100_000

// runInProcess runs one hook to its end, each step in a transaction of its own.
func (r *Registry) runInProcess(ctx context.Context, cx fw.Context, h *hook) error {
	in := hookInput{run: "static", number: 1}
	for in.number <= maxStaticSteps {
		row, _, _, err := readRow(ctx, r.db.Pool(), cx.Client(), false)
		if err != nil {
			return err
		}
		in.client = row
		// the hook may join a use case to this transaction: begun through dbtx.Own, its commit
		// runs those use cases' after-commit functions and a rollback drops them
		tx, err := dbtx.Own(r.db.Pool()).Begin(ctx)
		if err != nil {
			return err
		}
		in.tx = dbtx.New(tx)
		out, err := h.call(ctx, cx, in)
		if err != nil {
			_ = tx.Rollback(ctx)
			return err
		}
		if out.kind == outcomeFail {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("the hook %s failed: %s", h.name, out.code)
		}
		if err := tx.Commit(ctx); err != nil {
			return err
		}
		if out.kind == outcomeDone {
			return nil
		}
		in.checkpoint, in.number = out.checkpoint, in.number+1
	}
	return errors.New("the hook " + h.name + " did not finish")
}
