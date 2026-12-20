package workflow_test

import (
	"context"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
	"seroni.logres.io/go/workflow"
)

// The workflow the use cases below start, signal and cancel: a return approval that waits for a
// decision. Only the kind and the token are needed to call Start and Resume; the state graph
// (workflow.Define and Register) is declared once at start-up.
type (
	ReturnRequest struct{ OrderID string }
	ReturnData    struct{ OrderID string }
	ReturnOutput  struct{ Refunded bool }
	ReturnVerdict struct {
		Approved bool
		By       string
	}
)

var (
	returnKind    = workflow.NewKind[ReturnRequest, ReturnData, ReturnOutput]("return-approval")
	verdictToken  = workflow.NewToken[ReturnVerdict]("return-verdict")
	returnEvent   = event.MustType("acme:sales:return:requested")
	decidedEvent  = event.MustType("acme:sales:return:decided")
	cancelledType = event.MustType("acme:sales:return:withdrawn")
)

// Return is the aggregate a request creates and a decision or a withdrawal changes.
type Return struct {
	ID, OrderID, RunID, Status string
}

// AuditEntity names the aggregate for the audit row.
func (r Return) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Return", ID: r.ID} }

// ReturnRepository is the application's repository of returns.
type ReturnRepository = usecase.Repository[Return, string]

// ReturnEvent is the one event type the three use cases emit; Type says which.
type ReturnEvent struct {
	Meta     event.Metadata `json:"-"`
	ReturnID string         `json:"returnId"`
}

// Metadata returns the event's metadata.
func (e ReturnEvent) Metadata() event.Metadata { return e.Meta }

func allow(cx fw.Context) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("sales:return:manage"))
}

// RequestReturn is the command that opens a return and its approval workflow.
type RequestReturn struct {
	usecase.NoAuditData
	OrderID string
}

// RequestReturnUseCase starts a workflow run in the same plan that inserts the return.
type RequestReturnUseCase struct {
	usecase.NoValidation[RequestReturn]
	Returns   ReturnRepository
	Workflows *workflow.Workflows
	Ids       *fw.Ids
	Events    *event.Factory
}

// Authorize requires the permission to manage returns.
func (RequestReturnUseCase) Authorize(_ context.Context, cx fw.Context, _ RequestReturn) (usecase.Grant, error) {
	return allow(cx)
}

// Execute prepares the run with workflow.Start and puts its Step in the plan beside the insert. Both
// commit in one transaction with the event and the audit row: there is never a return without its
// run or a run without its return. Unique refuses a second active run for the same order.
func (u RequestReturnUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[RequestReturn], _ database.Conn) (*usecase.Plan[ReturnEvent], error) {
	order := cmd.Command().OrderID
	run, err := workflow.Start(u.Workflows, cx, returnKind, ReturnRequest{OrderID: order},
		workflow.Unique("return:"+order), workflow.Attr("order", order),
		workflow.Claim(verdictToken.For(order).Raw())) // a verdict that arrives early is kept
	if err != nil {
		return nil, err
	}
	ret := Return{ID: u.Ids.Generate(), OrderID: order, RunID: run.ID(), Status: "PENDING"}
	ev := ReturnEvent{Meta: u.Events.Metadata(cx, returnEvent, ret.ID), ReturnID: ret.ID}
	return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, ret), u.Returns), run.Step()), nil
}

// Start is called inside a use case's Execute: it prepares a new run for the caller's client and
// returns a Started whose Step goes into the plan. Nothing is written, and no dispatch job is
// sent, until the runner commits the plan.
func ExampleStart() {
	var (
		r       *usecase.Runner
		returns ReturnRepository
		wf      *workflow.Workflows // workflow.Declared.Build at start-up
		ids     *fw.Ids
		events  *event.Factory
	)
	requestReturn, _ := usecase.Define(r, usecase.MustName("request-return"),
		RequestReturnUseCase{Returns: returns, Workflows: wf, Ids: ids, Events: events})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("sales:return:manage"))
	_, _ = requestReturn.Run(context.Background(), cx, RequestReturn{OrderID: "ord_1"})
}

// ApproveReturn is the command that delivers a decision.
type ApproveReturn struct {
	usecase.NoAuditData
	ReturnID string
	By       string
}

// ApproveReturnUseCase changes the return and signals the waiting run, in one plan.
type ApproveReturnUseCase struct {
	usecase.NoValidation[ApproveReturn]
	usecase.NoRecordCheck[ApproveReturn, usecase.Loaded[Return]]
	Returns   ReturnRepository
	Workflows *workflow.Workflows
	Events    *event.Factory
}

// Authorize requires the permission to manage returns.
func (ApproveReturnUseCase) Authorize(_ context.Context, cx fw.Context, _ ApproveReturn) (usecase.Grant, error) {
	return allow(cx)
}

// Load finds the return of the caller's client.
func (u ApproveReturnUseCase) Load(ctx context.Context, cx fw.Context, cmd usecase.Authorized[ApproveReturn], db database.Conn) (usecase.Loaded[Return], bool, error) {
	return u.Returns.Find(ctx, db, cx.Client(), cmd.Command().ReturnID)
}

// WhenMissing is the error of a return that is not there.
func (ApproveReturnUseCase) WhenMissing() *usecase.Error {
	return usecase.NotFound(usecase.MustErrorCode("RETURN_NOT_FOUND"), "There is no such return.")
}

// Execute updates the return and, with workflow.Resume, delivers the typed verdict to the token the
// run waits on. The payload type is the token's, so a verdict of the wrong shape does not compile.
// RequireActive turns a signal nobody waits for into NOT_FOUND instead of a silent no-op.
func (u ApproveReturnUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[ApproveReturn], ret usecase.Loaded[Return], _ database.Conn) (*usecase.Plan[ReturnEvent], error) {
	r := ret.Get()
	signal, err := workflow.Resume(u.Workflows, cx, verdictToken.For(r.OrderID),
		ReturnVerdict{Approved: true, By: cmd.Command().By}, workflow.RequireActive())
	if err != nil {
		return nil, err
	}
	r.Status = "APPROVED"
	ev := ReturnEvent{Meta: u.Events.Metadata(cx, decidedEvent, r.ID), ReturnID: r.ID}
	return usecase.NewPlan(ev, usecase.Update(ret.With(r), u.Returns), signal.Step()), nil
}

// Resume is called inside a use case's Execute: it prepares a typed signal for a token a run waits
// on, and the Resumed's Step goes into the plan so the decision commits with the domain change.
func ExampleResume() {
	var (
		r       *usecase.Runner
		returns ReturnRepository
		wf      *workflow.Workflows
		events  *event.Factory
	)
	approve, _ := usecase.DefineLoaded(r, usecase.MustName("approve-return"),
		ApproveReturnUseCase{Returns: returns, Workflows: wf, Events: events})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("sales:return:manage"))
	_, _ = approve.Run(context.Background(), cx, ApproveReturn{ReturnID: "ret_1", By: "usr_7"})
}

// WithdrawReturn is the command that withdraws a return and cancels its run.
type WithdrawReturn struct {
	usecase.NoAuditData
	ReturnID string
}

// WithdrawReturnUseCase changes the return and cancels its workflow run, in one plan.
type WithdrawReturnUseCase struct {
	usecase.NoValidation[WithdrawReturn]
	usecase.NoRecordCheck[WithdrawReturn, usecase.Loaded[Return]]
	Returns   ReturnRepository
	Workflows *workflow.Workflows
	Events    *event.Factory
}

// Authorize requires the permission to manage returns.
func (WithdrawReturnUseCase) Authorize(_ context.Context, cx fw.Context, _ WithdrawReturn) (usecase.Grant, error) {
	return allow(cx)
}

// Load finds the return of the caller's client.
func (u WithdrawReturnUseCase) Load(ctx context.Context, cx fw.Context, cmd usecase.Authorized[WithdrawReturn], db database.Conn) (usecase.Loaded[Return], bool, error) {
	return u.Returns.Find(ctx, db, cx.Client(), cmd.Command().ReturnID)
}

// WhenMissing is the error of a return that is not there.
func (WithdrawReturnUseCase) WhenMissing() *usecase.Error {
	return usecase.NotFound(usecase.MustErrorCode("RETURN_NOT_FOUND"), "There is no such return.")
}

// Execute updates the return and plans the cancellation; Cancel returns the step itself, with no
// wrapper type, because there is nothing to read from it afterwards.
func (u WithdrawReturnUseCase) Execute(_ context.Context, cx fw.Context, _ usecase.Authorized[WithdrawReturn], ret usecase.Loaded[Return], _ database.Conn) (*usecase.Plan[ReturnEvent], error) {
	r := ret.Get()
	cancel, err := workflow.Cancel(u.Workflows, cx, r.RunID, "the customer withdrew the return")
	if err != nil {
		return nil, err
	}
	r.Status = "WITHDRAWN"
	ev := ReturnEvent{Meta: u.Events.Metadata(cx, cancelledType, r.ID), ReturnID: r.ID}
	return usecase.NewPlan(ev, usecase.Update(ret.With(r), u.Returns), cancel), nil
}

// Cancel is called inside a use case's Execute: it prepares the cancellation of a run of the
// caller's client, which a sleeping or waiting run honours promptly.
func ExampleCancel() {
	var (
		r       *usecase.Runner
		returns ReturnRepository
		wf      *workflow.Workflows
		events  *event.Factory
	)
	withdraw, _ := usecase.DefineLoaded(r, usecase.MustName("withdraw-return"),
		WithdrawReturnUseCase{Returns: returns, Workflows: wf, Events: events})
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("sales:return:manage"))
	_, _ = withdraw.Run(context.Background(), cx, WithdrawReturn{ReturnID: "ret_1"})
}
