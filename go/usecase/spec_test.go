package usecase_test

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/usecase"
)

type specCmd struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

var specCmdValidator = validate.For(func(c *specCmd) []validate.FieldRule {
	return []validate.FieldRule{
		validate.Bind(&c.Name, validate.NotBlank(), validate.MaxLength(10)),
	}
})

type specEvent struct {
	Meta event.Metadata `json:"-"`
	ID   string         `json:"id"`
	Name string         `json:"name"`
}

func (e specEvent) Metadata() event.Metadata { return e.Meta }

func TestCheckValidatorAndValidateWith(t *testing.T) {
	t.Parallel()
	if err := usecase.CheckValidator(specCmdValidator, specCmd{Name: "valid"}); err != nil {
		t.Fatalf("valid command failed: %v", err)
	}
	err := usecase.ValidateWith(specCmdValidator)(t.Context(), fw.ContextFor(fw.MustClientID("acme")), specCmd{Name: "   "})
	ue, ok := usecase.AsError(err)
	if !ok {
		t.Fatalf("expected *usecase.Error, got %T %v", err, err)
	}
	if ue.Kind() != usecase.KindValidation || ue.Code() != "VALIDATION" {
		t.Fatalf("kind=%v code=%q", ue.Kind(), ue.Code())
	}
	if got := ue.Details()["name"]; !strings.Contains(got, "blank") {
		t.Fatalf("details[name] = %q, want blank error", got)
	}
}

func TestDefineSpecAndDefineLoadedSpecRejectMissingHooks(t *testing.T) {
	t.Parallel()
	r := &usecase.Runner{}
	missingErr := usecase.NewErrorSpec(usecase.KindNotFound, usecase.MustErrorCode("ITEM_NOT_FOUND"), "there is no such item")

	if _, err := usecase.DefineSpec(r, usecase.Spec[specCmd, specEvent]{
		Name: usecase.MustName("create-item"),
		Execute: func(context.Context, fw.Context, usecase.Authorized[specCmd], *database.DB) (*usecase.Plan[specEvent], error) {
			return nil, nil
		},
	}); err == nil || !strings.Contains(err.Error(), "Authorize") {
		t.Fatalf("missing Authorize: err = %v", err)
	}

	if _, err := usecase.DefineSpec(r, usecase.Spec[specCmd, specEvent]{
		Name: usecase.MustName("create-item"),
		Authorize: func(context.Context, fw.Context, usecase.Valid[specCmd]) (usecase.Grant, error) {
			return usecase.Public(), nil
		},
	}); err == nil || !strings.Contains(err.Error(), "Execute") {
		t.Fatalf("missing Execute: err = %v", err)
	}

	if _, err := usecase.DefineLoadedSpec(r, usecase.LoadedSpec[specCmd, specEvent, string]{
		Name: usecase.MustName("update-item"),
		Authorize: func(context.Context, fw.Context, usecase.Valid[specCmd]) (usecase.Grant, error) {
			return usecase.Public(), nil
		},
		Load: func(context.Context, fw.Context, usecase.Authorized[specCmd], *database.DB) (string, bool, error) {
			return "loaded", true, nil
		},
		WhenMissing: missingErr.New,
		Execute: func(context.Context, fw.Context, usecase.Authorized[specCmd], string, *database.DB) (*usecase.Plan[specEvent], error) {
			return nil, nil
		},
	}); err == nil || !strings.Contains(err.Error(), "AuthorizeLoaded") {
		t.Fatalf("missing AuthorizeLoaded: err = %v", err)
	}
}

func TestErrorSpecBridgesUseCaseAndHTTPOperation(t *testing.T) {
	t.Parallel()
	spec := usecase.NewErrorSpec(usecase.KindConflict, usecase.MustErrorCode("ORDER_CLOSED"), "the order is closed")
	status, code, summary := spec.ErrorSpec()
	if status != http.StatusConflict || code != "ORDER_CLOSED" || summary != "the order is closed" {
		t.Fatalf("ErrorSpec() = (%d, %q, %q)", status, code, summary)
	}
	err := spec.New()
	if err.Kind() != usecase.KindConflict || err.Code() != "ORDER_CLOSED" || err.Message() != "the order is closed" {
		t.Fatalf("spec.New() = %+v", err)
	}
	custom := spec.WithMessage("order 42 is closed")
	if custom.Code() != "ORDER_CLOSED" || custom.Message() != "order 42 is closed" {
		t.Fatalf("spec.WithMessage() = %+v", custom)
	}
	// Compile-time and runtime check that usecase.ErrorSpec plugs directly into httpfw.Builder.ErrorSpec.
	var doc httpfw.DocumentedError = spec
	op := httpfw.Get[httpfw.NoBody]("/api/orders/{id}").ID("getOrder").Tag("orders").ErrorSpec(doc).Build()
	if op.ID() != "getOrder" {
		t.Fatalf("op.ID() = %q", op.ID())
	}
}
