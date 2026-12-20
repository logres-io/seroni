package admin_test

import (
	"context"
	"fmt"
	"net/http"

	"seroni.logres.io/go/admin"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/usecase"
)

// WaiveFee is the command of the admin action: waive the late fee of an invoice.
type WaiveFee struct {
	usecase.NoAuditData
	InvoiceID, Reason string
}

// FeeWaiver is the aggregate the use case creates.
type FeeWaiver struct{ ID, InvoiceID, Reason string }

// AuditEntity names the aggregate for the audit row.
func (w FeeWaiver) AuditEntity() usecase.Entity { return usecase.Entity{Type: "FeeWaiver", ID: w.ID} }

// FeeWaived is the event the use case emits.
type FeeWaived struct {
	Meta      event.Metadata `json:"-"`
	InvoiceID string         `json:"invoiceId"`
}

// Metadata returns the event's metadata.
func (e FeeWaived) Metadata() event.Metadata { return e.Meta }

var (
	feeWaived     = event.MustType("acme:billing:invoice:fee-waived")
	waiveFeePerm  = fw.MustPermission("billing:admin:invoices:manage")
	waiveFeeOp    = httpfw.Post[WaiveFeeBody, WaiveFeeResult]("/api/admin/invoices/{invoiceId}/waive-fee", waiveFeeRules)
	invoiceID     = httpfw.Path[string]("invoiceId")
	waiveFeeRules = validate.Of(validate.FieldOf(func(b *WaiveFeeBody) *string { return &b.Reason }, validate.NotBlank()))
)

type (
	// WaiveFeeBody is what the admin page posts.
	WaiveFeeBody struct {
		Reason string `json:"reason"`
	}
	// WaiveFeeResult is what it shows afterwards.
	WaiveFeeResult struct {
		InvoiceID string `json:"invoiceId"`
		Waived    bool   `json:"waived"`
	}
)

// WaiveFeeUseCase is the business operation behind the action.
type WaiveFeeUseCase struct {
	usecase.NoValidation[WaiveFee]
	Waivers usecase.Repository[FeeWaiver, string]
	Ids     *fw.Ids
	Events  *event.Factory
}

// Authorize requires the section's permission: the operation gate already checked it, and a use
// case that checks it again stays correct when something else, a job or a tool, runs it.
func (WaiveFeeUseCase) Authorize(_ context.Context, cx fw.Context, _ WaiveFee) (usecase.Grant, error) {
	return usecase.Require(cx, waiveFeePerm)
}

// Execute plans the waiver and the event.
func (u WaiveFeeUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[WaiveFee], _ database.Conn) (*usecase.Plan[FeeWaived], error) {
	c := cmd.Command()
	w := FeeWaiver{ID: u.Ids.Generate(), InvoiceID: c.InvoiceID, Reason: c.Reason}
	ev := FeeWaived{Meta: u.Events.Metadata(cx, feeWaived, c.InvoiceID), InvoiceID: c.InvoiceID}
	return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, w), u.Waivers)), nil
}

// An admin action is a section's typed operation whose handler runs a use case: the section names
// the operation with Serving, the registry's gate refuses a caller without the section's
// permission before the handler runs, and the handler maps the committed event to the response.
// The section is plain data, so this example checks it without an application.
func ExampleSection_Serving_usecase() {
	op := waiveFeeOp.ID("waiveInvoiceFee").Summary("Waive an invoice's late fee").Tag("admin").
		Path(invoiceID).Status(http.StatusOK).Permission(waiveFeePerm).Build()
	section := admin.NewSection("invoices", "Invoices", "/admin/invoices", waiveFeePerm.String()).
		WithDescription("Look at invoices and waive late fees.").Serving(op)
	fmt.Println(section.Problems(), admin.Problems([]admin.Section{section}, fw.MustApplicationCode("billing")))

	// in the build function the handler runs the defined use case; it is not run here
	build := func() {
		var (
			r       *usecase.Runner
			waivers usecase.Repository[FeeWaiver, string]
			ids     *fw.Ids
			events  *event.Factory
		)
		waive, err := usecase.Define(r, usecase.MustName("waive-fee"), WaiveFeeUseCase{Waivers: waivers, Ids: ids, Events: events})
		if err != nil {
			panic(err)
		}
		rt := httpfw.NewRoutes("billing-admin")
		rt.Bind(httpfw.Handle(op, func(ctx context.Context, cx fw.Context, in httpfw.In[WaiveFeeBody]) (WaiveFeeResult, error) {
			id := invoiceID.Value(in.Params)
			if _, err := waive.Run(ctx, cx, WaiveFee{InvoiceID: id, Reason: in.Body.Reason}); err != nil {
				return WaiveFeeResult{}, err
			}
			return WaiveFeeResult{InvoiceID: id, Waived: true}, nil
		}))
	}
	_ = build
	// Output: [] []
}
