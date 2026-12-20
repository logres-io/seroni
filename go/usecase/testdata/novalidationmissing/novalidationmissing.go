// Package novalidationmissing has neither Validate nor the NoValidation embed: it must not compile.
package novalidationmissing

import (
	"context"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

type ev struct{ Meta event.Metadata }

func (e ev) Metadata() event.Metadata { return e.Meta }

type open struct{}

func (open) Execute(context.Context, fw.Context, usecase.Authorized[string], database.Conn) (*usecase.Plan[ev], error) {
	return nil, nil
}

func define(r *usecase.Runner) {
	_, _ = usecase.Define[string, ev](r, usecase.MustName("open"), open{})
}

func (open) Authorize(context.Context, fw.Context, string) (usecase.Grant, error) {
	return usecase.Public(), nil
}
