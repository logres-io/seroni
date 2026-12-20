// Package novalidation embeds NoValidation and declares no Validate: it compiles.
package novalidation

import (
	"context"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

type ev struct{ Meta event.Metadata }

func (e ev) Metadata() event.Metadata { return e.Meta }

type open struct {
	usecase.NoValidation[string]
}

func (open) Execute(context.Context, fw.Context, usecase.Authorized[string], database.Conn) (*usecase.Plan[ev], error) {
	return nil, nil
}

func define(r *usecase.Runner) {
	_, _ = usecase.Define[string, ev](r, usecase.MustName("open"), open{})
}

func (open) Authorize(context.Context, fw.Context, string) (usecase.Grant, error) {
	return usecase.Public(), nil
}
