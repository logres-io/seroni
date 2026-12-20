package mcp_test

import (
	"context"
	"net/http"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/mcp"
	"seroni.logres.io/go/usecase"
)

// CancelOrder is the command of the use case.
type CancelOrder struct {
	usecase.NoAuditData
	OrderID, Reason string
}

// Order is the aggregate: it only names itself for the audit row.
type Order struct{ ID string }

// AuditEntity names the aggregate for the audit row.
func (o Order) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Order", ID: o.ID} }

// OrderCancelled is the event the use case emits.
type OrderCancelled struct {
	Meta    event.Metadata `json:"-"`
	OrderID string         `json:"orderId"`
}

// Metadata returns the event's metadata.
func (e OrderCancelled) Metadata() event.Metadata { return e.Meta }

var orderCancelled = event.MustType("acme:sales:order:cancelled")

// CancelOrderUseCase loads the order, and plans the change and the event.
type CancelOrderUseCase struct {
	usecase.NoValidation[CancelOrder]
	usecase.NoRecordCheck[CancelOrder, usecase.Loaded[Order]]
	Orders usecase.Repository[Order, string]
	Events *event.Factory
}

// Authorize requires the permission the tool's operation declares.
func (CancelOrderUseCase) Authorize(_ context.Context, cx fw.Context, _ CancelOrder) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("sales:order:manage"))
}

// Load finds the order of the caller's client.
func (u CancelOrderUseCase) Load(ctx context.Context, cx fw.Context, cmd usecase.Authorized[CancelOrder], db database.Conn) (usecase.Loaded[Order], bool, error) {
	return u.Orders.Find(ctx, db, cx.Client(), cmd.Command().OrderID)
}

// WhenMissing is the error of an order that is not there.
func (CancelOrderUseCase) WhenMissing() *usecase.Error {
	return usecase.NotFound(usecase.MustErrorCode("ORDER_NOT_FOUND"), "There is no such order.")
}

// Execute plans the update and the event.
func (u CancelOrderUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[CancelOrder], order usecase.Loaded[Order], _ database.Conn) (*usecase.Plan[OrderCancelled], error) {
	id := order.Get().ID
	ev := OrderCancelled{Meta: u.Events.Metadata(cx, orderCancelled, id), OrderID: id}
	return usecase.NewPlan(ev, usecase.Update(order.With(order.Get()), u.Orders)), nil
}

type (
	// CancelOrderBody is the tool's argument.
	CancelOrderBody struct {
		Reason string `json:"reason"`
	}
	// OrderView is the tool's result.
	OrderView struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
)

var (
	orderID = httpfw.Path[string]("orderId")

	// CancelOrderOp is POST /api/orders/{orderId}/cancel.
	CancelOrderOp = httpfw.Post[CancelOrderBody, OrderView]("/api/orders/{orderId}/cancel",
		validate.Of(validate.FieldOf(func(b *CancelOrderBody) *string { return &b.Reason }, validate.NotBlank()))).
		ID("cancelOrder").Path(orderID).Status(http.StatusOK).
		Permission(fw.MustPermission("sales:order:manage")).Build()
)

// An MCP tool has no handler of its own: it is a typed operation named as a tool, so what runs
// when an agent calls it is the operation's handler. That handler runs the defined use case, the
// same way it does for a browser, and a use case failure comes back to the agent as the error
// envelope with its code. The tool is declared with mcp.ToolFor, the handler with httpfw.Handle.
func ExampleDeclared_Tools_usecase() {
	setup := func(app *fw.App, web *httpfw.Declared, r *usecase.Runner, orders usecase.Repository[Order, string], events *event.Factory) {
		web.Operations(CancelOrderOp)
		agents := mcp.Declare(app, web)
		agents.Tools(mcp.ToolFor(CancelOrderOp, "cancel_order",
			"Cancel an order that has not shipped, with a reason. A cancelled order cannot be reopened.").Destructive())

		// in the build function: the handler the tool and the HTTP route both run
		cancelOrder, err := usecase.DefineLoaded(r, usecase.MustName("cancel-order"),
			CancelOrderUseCase{Orders: orders, Events: events})
		if err != nil {
			panic(err)
		}
		rt := httpfw.NewRoutes("orders")
		rt.Bind(httpfw.Handle(CancelOrderOp, func(ctx context.Context, cx fw.Context, in httpfw.In[CancelOrderBody]) (OrderView, error) {
			id := orderID.Value(in.Params)
			if _, err := cancelOrder.Run(ctx, cx, CancelOrder{OrderID: id, Reason: in.Body.Reason}); err != nil {
				return OrderView{}, err
			}
			return OrderView{ID: id, Status: "CANCELLED"}, nil
		}))
		web.AddRoutes(rt)
	}
	_ = setup
}
