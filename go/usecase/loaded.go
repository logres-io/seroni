package usecase

import (
	"context"
	"errors"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
)

// LoadedUseCase is a use case that works on one stored record (write-path contract section 3a):
// after Authorize (which sees the command and the caller only) the runner calls Load, then the
// record-level check if the use case has one, and Execute receives the record that was checked.
// Order inside one attempt: Validate, Authorize, Load, AuthorizeLoaded, Execute. Register it with
// [DefineLoaded], which takes the name; like [UseCase] it has no Name method and has Authorize,
// so one without Authorize does not compile.
//
// The record-level check, AuthorizeLoaded, is part of the interface, so a use case that forgets it
// or declares it with a drifted signature does not compile. One with nothing to check embeds
// [NoRecordCheck], which says so.
type LoadedUseCase[C any, E event.Event, L any] interface {
	// Validate checks the command without loading data; nil when there is nothing to check.
	// Embed [NoValidation] when there is nothing to check.
	Validate(ctx context.Context, cx fw.Context, cmd C) error
	// Authorize is the permission-level check, as for [UseCase]; a caller refused here causes no read.
	Authorize(ctx context.Context, cx fw.Context, cmd C) (Grant, error)
	// Load finds the record once per attempt, filtered by the Context's client (another client's
	// record is missing). found=false ends the run with [LoadedUseCase.WhenMissing]'s error
	// (conventionally NOT_FOUND); the record check and Execute do not run. An error is INTERNAL / LOAD.
	// It reads through db, the connection the runner hands it (see [UseCase]): the caller's
	// transaction in a joined run.
	Load(ctx context.Context, cx fw.Context, cmd Authorized[C], db database.Conn) (record L, found bool, err error)
	// WhenMissing is the error of a missing record.
	WhenMissing() *Error
	// AuthorizeLoaded is the record-level access check (authorizeLoaded). Return a *Error to refuse
	// (conventionally AUTHORIZATION); a rule that must not reveal that the record exists returns
	// WhenMissing's error instead. Any other error is INTERNAL / AUTHORIZE, the cause logged and
	// never shown. Embed [NoRecordCheck] when there is nothing to check.
	AuthorizeLoaded(ctx context.Context, cx fw.Context, cmd Authorized[C], record L) error
	// Execute receives the record that was loaded and checked, applies the rules and returns the plan.
	Execute(ctx context.Context, cx fw.Context, cmd Authorized[C], record L, db database.Conn) (*Plan[E], error)
}

// NoRecordCheck is the explicit "this use case has no record-level check": embed it in a loaded
// use case and the AuthorizeLoaded requirement is met by a method that permits. It is a choice made
// in the use case's declaration, visible in review; a use case that defines its own AuthorizeLoaded
// with a drifted signature does not compile, because the method then shadows this one.
type NoRecordCheck[C any, L any] struct{}

// AuthorizeLoaded permits every record.
func (NoRecordCheck[C, L]) AuthorizeLoaded(context.Context, fw.Context, Authorized[C], L) error {
	return nil
}

// loadedPhases adapts a [LoadedUseCase] to the runner's phases.
type loadedPhases[C any, E event.Event, L any] struct {
	LoadedUseCase[C, E, L]
}

func (p loadedPhases[C, E, L]) run(ctx context.Context, cx fw.Context, cmd Authorized[C], db database.Conn, step *string) (*Plan[E], error) {
	*step = stepLoad
	record, found, err := p.Load(ctx, cx, cmd, db)
	if err != nil {
		return nil, err
	}
	if !found {
		missing := p.WhenMissing()
		if missing == nil {
			return nil, errors.New("WhenMissing returned no error")
		}
		return nil, missing
	}
	*step = stepAuthorize
	if err := p.AuthorizeLoaded(ctx, cx, cmd, record); err != nil {
		return nil, err
	}
	*step = stepExecute
	return p.Execute(ctx, cx, cmd, record, db)
}

// DefineLoaded registers a [LoadedUseCase] with the runner; the returned [Defined] runs it like any
// other. It fails for a zero name, a zero policy, or a use case whose WhenMissing is nil.
func DefineLoaded[C any, E event.Event, L any](r *Runner, name Name, uc LoadedUseCase[C, E, L], opts ...DefineOption) (*Defined[C, E], error) {
	if uc.WhenMissing() == nil {
		return nil, fmt.Errorf("usecase.DefineLoaded %s: WhenMissing returns no error", name)
	}
	return define[C, E](r, name, loadedPhases[C, E, L]{uc}, opts)
}
