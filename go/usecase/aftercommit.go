package usecase

import (
	"context"
	"errors"
	"fmt"
	"log/slog"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
)

// afterCommitStep is a function run once the run's writes are committed.
type afterCommitStep struct{ fn func(ctx context.Context) }

// AfterCommit returns the plan step that writes nothing and runs fn once, with the run's context
// (the one Run was given, carrying the run's span, so a line logged with it carries trace_id and
// span_id), after the run's writes are committed (write-path contract section 7, amendments
// 2026-12-04 and 2026-12-20). fn runs for the attempt that committed only: never for an attempt
// discarded by a conflict and never when the run fails or rolls back. In a joined run
// ([Defined.RunJoined]) the commit is the caller's: fn runs once the caller's transaction is
// committed, after the work that owns it returned, and never when that transaction rolls back.
// Several run in plan order, after the commit; in a run of its own, before Run returns.
//
// It is the seam of the framework's modules that count or log what a run wrote, such as the mail
// module's metric and log line: an application does its after-commit work in a receiver of the
// event, never here. fn should be quick: Run waits for it (the owner of the transaction does, for a
// joined run). The mail module's direct send (the smtp and custom drivers) is the one that waits on
// a network call, bounded by the sender's own timeout.
// fn must not fail the caller: a panic in it is recovered and logged,
// and the run stays committed. A nil fn does nothing.
//
// It is neither an aggregate step nor an append: a plan of events and after-commit steps with no
// aggregate step is allowed, and a NoChange plan cannot carry one.
func AfterCommit(fn func(ctx context.Context)) Step { return afterCommitStep{fn: fn} }

func (afterCommitStep) step()                                  {}
func (afterCommitStep) aggregate() (fw.ClientID, Entity, bool) { return fw.ClientID{}, Entity{}, false }

// apply is never called: the runner skips the step while writing and runs it after the commit.
func (afterCommitStep) apply(context.Context, *database.Tx) (bool, error) {
	return false, errors.New("usecase: an after-commit step is run by the runner")
}

// afterCommitFuncs returns the plan's after-commit functions in plan order, each bound to the run's
// context and wrapped so that a panic is recovered and logged: the run is committed and stays a
// success.
func afterCommitFuncs(ctx context.Context, steps []Step, log *slog.Logger) []func() {
	var fns []func()
	for _, s := range steps {
		ac, ok := s.(afterCommitStep)
		if !ok || ac.fn == nil {
			continue
		}
		fns = append(fns, func() {
			defer func() {
				if p := recover(); p != nil {
					log.ErrorContext(ctx, "an after-commit function panicked; the run stays committed", slog.String("panic", fmt.Sprint(p)),
						slog.String(errlog.KeyStack, errlog.Recovered(p).Stack))
				}
			}()
			ac.fn(ctx)
		})
	}
	return fns
}
