package httpfw_test

import (
	"context"
	"fmt"
	"net/http"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/httpfw/validate"
	"seroni.logres.io/go/usecase"
)

// The declarations the use-case examples of this file share: a PlaceOrder use case, the wire
// types of its operation and the operation itself.

// PlaceOrder is the command the use case takes.
type PlaceOrder struct {
	usecase.NoAuditData
	Customer string
}

// Order is the aggregate the use case creates.
type Order struct{ ID, Customer string }

// AuditEntity names the aggregate for the audit row.
func (o Order) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Order", ID: o.ID} }

// OrderPlaced is the event the use case emits.
type OrderPlaced struct {
	Meta     event.Metadata `json:"-"`
	OrderID  string         `json:"orderId"`
	Customer string         `json:"customer"`
}

// Metadata returns the event's metadata.
func (e OrderPlaced) Metadata() event.Metadata { return e.Meta }

var (
	orderPlaced = event.MustType("acme:sales:order:placed")
	// OrderClosed is the failure the use case reports when a customer's account is closed.
	orderClosed = usecase.NewErrorSpec(usecase.KindBusinessRule,
		usecase.MustErrorCode("CUSTOMER_CLOSED"), "the customer's account is closed")
)

// PlaceOrderUseCase is the business operation: it never touches HTTP.
type PlaceOrderUseCase struct {
	usecase.NoValidation[PlaceOrder]
	Orders usecase.Repository[Order, string]
	Ids    *fw.Ids
	Events *event.Factory
}

// Authorize requires the permission the HTTP operation also declares.
func (PlaceOrderUseCase) Authorize(_ context.Context, cx fw.Context, _ PlaceOrder) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("sales:order:manage"))
}

// Execute returns the plan: the event and the insert.
func (u PlaceOrderUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[PlaceOrder], _ database.Conn) (*usecase.Plan[OrderPlaced], error) {
	order := Order{ID: u.Ids.Generate(), Customer: cmd.Command().Customer}
	placed := OrderPlaced{Meta: u.Events.Metadata(cx, orderPlaced, order.ID), OrderID: order.ID, Customer: order.Customer}
	return usecase.NewPlan(placed, usecase.Insert(usecase.NewFresh(cx, order), u.Orders)), nil
}

// PlaceOrderBody and OrderView are the wire types: separate from the command and the event, so
// the HTTP contract can change without the domain changing.
type (
	PlaceOrderBody struct {
		Customer string `json:"customer"`
	}
	OrderView struct {
		ID       string `json:"id"`
		Customer string `json:"customer"`
	}
)

var placeOrderRules = validate.Of(
	validate.FieldOf(func(b *PlaceOrderBody) *string { return &b.Customer }, validate.NotBlank()),
)

// PlaceOrderOp is POST /api/orders. The documented error is the use case's own ErrorSpec, so the
// OpenAPI document and the use case share one declaration of the failure.
var PlaceOrderOp = httpfw.Post[PlaceOrderBody, OrderView]("/api/orders", placeOrderRules).
	ID("placeOrder").Summary("Place an order").
	Status(http.StatusCreated).Permission(fw.MustPermission("sales:order:manage")).
	ErrorSpec(orderClosed).Build()

// OrderPlacer is the one method of *usecase.Defined a handler needs; depending on it lets a handler be
// tested with a stub, and the real *usecase.Defined satisfies it.
type OrderPlacer interface {
	Run(ctx context.Context, cx fw.Context, cmd PlaceOrder) (usecase.Committed[OrderPlaced], error)
}

// bindPlaceOrder is the handler of the operation: it maps the wire body to the command, runs the
// use case and maps the committed event to the response. A returned *usecase.Error is already a
// httpfw.ServiceError, so the handler returns it unchanged and the framework answers with its
// status, code and message.
func bindPlaceOrder(rt *httpfw.Routes, place OrderPlacer) {
	rt.Bind(httpfw.Handle(PlaceOrderOp, func(ctx context.Context, cx fw.Context, in httpfw.In[PlaceOrderBody]) (OrderView, error) {
		done, err := place.Run(ctx, cx, PlaceOrder{Customer: in.Body.Customer})
		if err != nil {
			return OrderView{}, err
		}
		placed, _ := done.Event()
		in.ResponseHeader.Add("Location", "/api/orders/"+placed.OrderID)
		return OrderView{ID: placed.OrderID, Customer: placed.Customer}, nil
	}))
}

// An operation bound to a use case: the handler maps the body to the command, runs the defined use
// case (Defined.Run, one transaction) and maps the committed event to the response. The use case
// is defined once at start-up, in the build function, and the handler closes over it.
func ExampleHandle_usecase() {
	var (
		r      *usecase.Runner // usecase.NewRunner(b, outbox, db) at boot
		orders usecase.Repository[Order, string]
		ids    *fw.Ids
		events *event.Factory
	)
	placeOrder, err := usecase.Define(r, usecase.MustName("place-order"),
		PlaceOrderUseCase{Orders: orders, Ids: ids, Events: events})
	if err != nil {
		panic(err) // a zero name or policy: a wiring bug
	}

	rt := httpfw.NewRoutes("orders")
	bindPlaceOrder(rt, placeOrder)
	_, _ = httpfw.Compile([]*httpfw.Routes{rt}, httpfw.WithDeclared(PlaceOrderOp))
}

// A use case's failure is a *usecase.Error, which is a httpfw.ServiceError: returned from the
// handler it is answered with the use case's status (BUSINESS_RULE is 409), code and message in the
// error envelope. The handler maps nothing. Here a stub stands in for the defined use case and
// fails the way a closed customer account would.
func ExampleServiceError_usecase() {
	rt := httpfw.NewRoutes("orders")
	bindPlaceOrder(rt, closedAccount{})
	d, err := httpfw.Compile([]*httpfw.Routes{rt}, httpfw.WithDeclared(PlaceOrderOp), httpfw.WithResolver(acmeManager{}))
	if err != nil {
		panic(err)
	}
	serve(d, "POST", "/api/orders", `{"customer":"Ada"}`)
	fmt.Println(orderClosed.Kind, orderClosed.Code)
	// Output:
	// 409 {"error":"CUSTOMER_CLOSED","message":"Customer Ada has closed the account."}
	// BUSINESS_RULE CUSTOMER_CLOSED
}

// acmeManager resolves every request to a caller of client acme who holds the permission; in a
// real application the sessions module's resolver does this.
type acmeManager struct{}

func (acmeManager) Resolve(*http.Request) (fw.Context, error) {
	return fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("sales:order:manage")), nil
}

// closedAccount is a stub OrderPlacer whose use case refuses every order.
type closedAccount struct{}

func (closedAccount) Run(context.Context, fw.Context, PlaceOrder) (usecase.Committed[OrderPlaced], error) {
	return usecase.Committed[OrderPlaced]{}, orderClosed.WithMessage("Customer Ada has closed the account.")
}
