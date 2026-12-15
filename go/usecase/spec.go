package usecase

import (
	"context"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw/validate"
)

// ValidationFailed is the error code used by [CheckValidator] and [ValidateWith].
var ValidationFailed = MustErrorCode("VALIDATION")

// Spec is a declarative [UseCase]: write Name, Validate (optional), Authorize (required), and
// Execute (required) in one struct literal and register it with [DefineSpec].
type Spec[C any, E event.Event] struct {
	Name      Name
	Validate  func(ctx context.Context, cx fw.Context, cmd C) error
	Authorize func(ctx context.Context, cx fw.Context, cmd Valid[C]) (Grant, error)
	Execute   func(ctx context.Context, cx fw.Context, cmd Authorized[C], db *database.DB) (*Plan[E], error)
}

type specAdapter[C any, E event.Event] struct {
	spec Spec[C, E]
}

func (a specAdapter[C, E]) Name() Name { return a.spec.Name }

func (a specAdapter[C, E]) Validate(ctx context.Context, cx fw.Context, cmd C) error {
	if a.spec.Validate == nil {
		return nil
	}
	return a.spec.Validate(ctx, cx, cmd)
}

func (a specAdapter[C, E]) Authorize(ctx context.Context, cx fw.Context, cmd Valid[C]) (Grant, error) {
	return a.spec.Authorize(ctx, cx, cmd)
}

func (a specAdapter[C, E]) Execute(ctx context.Context, cx fw.Context, cmd Authorized[C], db *database.DB) (*Plan[E], error) {
	return a.spec.Execute(ctx, cx, cmd, db)
}

// DefineSpec registers a declarative [Spec] with the runner. It fails if Authorize or Execute is
// nil (in addition to [Define]'s checks).
func DefineSpec[C any, E event.Event](r *Runner, spec Spec[C, E], opts ...DefineOption) (*Defined[C, E], error) {
	if spec.Authorize == nil {
		return nil, fmt.Errorf("usecase.DefineSpec %s: Authorize is required", spec.Name)
	}
	if spec.Execute == nil {
		return nil, fmt.Errorf("usecase.DefineSpec %s: Execute is required", spec.Name)
	}
	return Define[C, E](r, specAdapter[C, E]{spec: spec}, opts...)
}

// LoadedSpec is a declarative [LoadedUseCase]: write Name, Validate (optional), Authorize
// (required), Load (required), WhenMissing (required), AuthorizeLoaded (required — use
// [NoRecordAuth] when there is no record-level check), and Execute (required) in one struct
// literal and register it with [DefineLoadedSpec].
type LoadedSpec[C any, E event.Event, L any] struct {
	Name            Name
	Validate        func(ctx context.Context, cx fw.Context, cmd C) error
	Authorize       func(ctx context.Context, cx fw.Context, cmd Valid[C]) (Grant, error)
	Load            func(ctx context.Context, cx fw.Context, cmd Authorized[C], db *database.DB) (record L, found bool, err error)
	WhenMissing     func() *Error
	AuthorizeLoaded func(ctx context.Context, cx fw.Context, cmd Authorized[C], record L) error
	Execute         func(ctx context.Context, cx fw.Context, cmd Authorized[C], record L, db *database.DB) (*Plan[E], error)
}

// NoRecordAuth is the explicit opt-out for [LoadedSpec.AuthorizeLoaded] when a loaded use case has
// no record-level access check (the declarative counterpart to embedding [NoRecordCheck]).
func NoRecordAuth[C any, L any]() func(context.Context, fw.Context, Authorized[C], L) error {
	return func(context.Context, fw.Context, Authorized[C], L) error { return nil }
}

type loadedSpecAdapter[C any, E event.Event, L any] struct {
	spec LoadedSpec[C, E, L]
}

func (a loadedSpecAdapter[C, E, L]) Name() Name { return a.spec.Name }

func (a loadedSpecAdapter[C, E, L]) Validate(ctx context.Context, cx fw.Context, cmd C) error {
	if a.spec.Validate == nil {
		return nil
	}
	return a.spec.Validate(ctx, cx, cmd)
}

func (a loadedSpecAdapter[C, E, L]) Authorize(ctx context.Context, cx fw.Context, cmd Valid[C]) (Grant, error) {
	return a.spec.Authorize(ctx, cx, cmd)
}

func (a loadedSpecAdapter[C, E, L]) Load(ctx context.Context, cx fw.Context, cmd Authorized[C], db *database.DB) (L, bool, error) {
	return a.spec.Load(ctx, cx, cmd, db)
}

func (a loadedSpecAdapter[C, E, L]) WhenMissing() *Error { return a.spec.WhenMissing() }

func (a loadedSpecAdapter[C, E, L]) AuthorizeLoaded(ctx context.Context, cx fw.Context, cmd Authorized[C], record L) error {
	return a.spec.AuthorizeLoaded(ctx, cx, cmd, record)
}

func (a loadedSpecAdapter[C, E, L]) Execute(ctx context.Context, cx fw.Context, cmd Authorized[C], record L, db *database.DB) (*Plan[E], error) {
	return a.spec.Execute(ctx, cx, cmd, record, db)
}

// DefineLoadedSpec registers a declarative [LoadedSpec] with the runner. It fails if Authorize,
// Load, WhenMissing, AuthorizeLoaded (use [NoRecordAuth] to opt out explicitly), or Execute is nil.
func DefineLoadedSpec[C any, E event.Event, L any](r *Runner, spec LoadedSpec[C, E, L], opts ...DefineOption) (*Defined[C, E], error) {
	if spec.Authorize == nil {
		return nil, fmt.Errorf("usecase.DefineLoadedSpec %s: Authorize is required", spec.Name)
	}
	if spec.Load == nil {
		return nil, fmt.Errorf("usecase.DefineLoadedSpec %s: Load is required", spec.Name)
	}
	if spec.WhenMissing == nil {
		return nil, fmt.Errorf("usecase.DefineLoadedSpec %s: WhenMissing is required", spec.Name)
	}
	if spec.AuthorizeLoaded == nil {
		return nil, fmt.Errorf("usecase.DefineLoadedSpec %s: AuthorizeLoaded is required (use usecase.NoRecordAuth when there is no record check)", spec.Name)
	}
	if spec.Execute == nil {
		return nil, fmt.Errorf("usecase.DefineLoadedSpec %s: Execute is required", spec.Name)
	}
	return DefineLoaded[C, E, L](r, loadedSpecAdapter[C, E, L]{spec: spec}, opts...)
}

// CheckValidator validates cmd with a [*validate.Validator] and returns nil when valid, or a
// VALIDATION [*Error] carrying every field error in its Details map ("field" -> message).
func CheckValidator[C any](v *validate.Validator[C], cmd C) error {
	if v == nil {
		return nil
	}
	errs := v.Validate(cmd)
	if len(errs) == 0 {
		return nil
	}
	details := make(map[string]string, len(errs))
	for _, fe := range errs {
		if prev, exists := details[fe.Field]; exists {
			details[fe.Field] = prev + "; " + fe.Message
		} else {
			details[fe.Field] = fe.Message
		}
	}
	return Validation(ValidationFailed, "The command failed validation.").WithDetails(details)
}

// ValidateWith adapts a [*validate.Validator] for [Spec.Validate] or [LoadedSpec.Validate] so HTTP
// validation and use-case validation share one rule declaration.
func ValidateWith[C any](v *validate.Validator[C]) func(context.Context, fw.Context, C) error {
	return func(_ context.Context, _ fw.Context, cmd C) error {
		return CheckValidator(v, cmd)
	}
}
