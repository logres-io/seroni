package longrun_test

import (
	"context"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/longrun"
	"seroni.logres.io/go/usecase"
)

// The three types of an invoice export, and its kind.
type (
	InvoiceExportParams     struct{ Since time.Time }
	InvoiceExportCheckpoint struct{ AfterID string }
	InvoiceExportResult     struct{ Rows int64 }
)

var (
	invoiceExportKind = longrun.NewKind[InvoiceExportParams, InvoiceExportCheckpoint, InvoiceExportResult]("invoice-export",
		longrun.MaxActive(2))
	exportRequested = event.MustType("acme:billing:export:requested")
)

// RequestInvoiceExport is the command.
type RequestInvoiceExport struct {
	usecase.NoAuditData
	Since time.Time
}

// InvoiceExportRequested is the event; it carries the run's id so the caller can say where the run is.
type InvoiceExportRequested struct {
	Meta  event.Metadata `json:"-"`
	RunID string         `json:"runId"`
}

// Metadata returns the event's metadata.
func (e InvoiceExportRequested) Metadata() event.Metadata { return e.Meta }

// RequestInvoiceExportUseCase starts a long run.
type RequestInvoiceExportUseCase struct {
	usecase.NoValidation[RequestInvoiceExport]
	Runs   *longrun.Runs
	Events *event.Factory
}

// Authorize requires the permission to export invoices.
func (RequestInvoiceExportUseCase) Authorize(_ context.Context, cx fw.Context, _ RequestInvoiceExport) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("billing:invoice:export"))
}

// Execute prepares the run with longrun.Start and puts its Step in the plan. The run's record, its
// dispatch job and its time-limit timer are written in the plan's transaction, so the run exists
// exactly when the use case committed. The Step is the plan's only write, and a plan needs an
// aggregate step: the run's record is one. A client at its MaxActive limit refuses the plan with
// BUSINESS_RULE / LONG_RUN_LIMIT.
func (u RequestInvoiceExportUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[RequestInvoiceExport], _ database.Conn) (*usecase.Plan[InvoiceExportRequested], error) {
	run, err := longrun.Start(u.Runs, cx, invoiceExportKind, InvoiceExportParams{Since: cmd.Command().Since})
	if err != nil {
		return nil, err
	}
	ev := InvoiceExportRequested{Meta: u.Events.Metadata(cx, exportRequested, run.ID()), RunID: run.ID()}
	return usecase.NewPlan(ev, run.Step()), nil
}

// Start is called inside a use case's Execute: it prepares a run of a kind for the caller's client
// and returns a Started with the run's id and the plan Step that writes it. The kind needs a step
// function registered with Handle in the build function, or Start fails.
func ExampleStart() {
	var (
		r      *usecase.Runner
		runs   *longrun.Runs // longrun.Declared.Build, then longrun.Handle for each kind
		events *event.Factory
	)
	requestExport, _ := usecase.Define(r, usecase.MustName("request-invoice-export"),
		RequestInvoiceExportUseCase{Runs: runs, Events: events})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("billing:invoice:export"))
	done, err := requestExport.Run(context.Background(), cx, RequestInvoiceExport{Since: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)})
	if err != nil {
		return
	}
	if requested, ok := done.Event(); ok {
		_ = requested.RunID // the id the caller polls, or follows on the run's push topic
	}
}
