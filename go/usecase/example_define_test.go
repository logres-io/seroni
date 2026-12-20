package usecase_test

import (
	"context"
	"fmt"
	"log"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// PlaceOrder is the command: what the caller asks for. A command that records nothing of itself
// in the audit row embeds usecase.NoAuditData (or implements usecase.AuditData to record fields).
type PlaceOrder struct {
	usecase.NoAuditData
	Customer string
}

// Order is the aggregate the use case creates.
type Order struct{ ID, Customer string }

// AuditEntity names the aggregate for the audit row.
func (o Order) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Order", ID: o.ID} }

// OrderPlaced is the result event; the runner writes it to the outbox in the same transaction.
type OrderPlaced struct {
	Meta     event.Metadata `json:"-"`
	OrderID  string         `json:"orderId"`
	Customer string         `json:"customer"`
}

// Metadata returns the event's metadata.
func (e OrderPlaced) Metadata() event.Metadata { return e.Meta }

var orderPlacedType = event.MustType("acme:sales:order:placed")

// PlaceOrderUseCase is one business operation. It has three phases and nothing else: no name (the
// name is an argument of Define), no transaction, no SQL of its own.
type PlaceOrderUseCase struct {
	usecase.NoValidation[PlaceOrder] // nothing to check about the command's shape
	Orders                           usecase.Repository[Order, string]
	Ids                              *fw.Ids
	Events                           *event.Factory
}

// Authorize decides whether the caller may do this at all. Require grants when the Context holds
// the permission and returns an AUTHORIZATION error otherwise.
func (PlaceOrderUseCase) Authorize(_ context.Context, cx fw.Context, _ PlaceOrder) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("sales:orders:write"))
}

// Execute applies the rules and returns the plan to write. It receives the Authorized command,
// which only the runner can make, and it never begins or commits anything.
func (u PlaceOrderUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[PlaceOrder], _ database.Conn) (*usecase.Plan[OrderPlaced], error) {
	order := Order{ID: u.Ids.Generate(), Customer: cmd.Command().Customer}
	placed := OrderPlaced{
		Meta:    u.Events.Metadata(cx, orderPlacedType, order.ID),
		OrderID: order.ID, Customer: order.Customer,
	}
	// The first argument is the result event; the steps are the writes. NewFresh binds the new
	// aggregate to the caller's client, so a use case cannot create another client's data.
	return usecase.NewPlan(placed, usecase.Insert(usecase.NewFresh(cx, order), u.Orders)), nil
}

// Define registers a use case with the runner under a name (used in logs, metrics and the audit
// row's operation). The returned value runs it: Validate, Authorize, Execute, then one transaction
// for the writes, the events and the audit row.
func ExampleDefine() {
	var (
		r      *usecase.Runner // usecase.NewRunner(b, outbox, db) at boot
		orders usecase.Repository[Order, string]
		ids    *fw.Ids
		events *event.Factory
	)

	placeOrder, err := usecase.Define(r, usecase.MustName("place-order"),
		PlaceOrderUseCase{Orders: orders, Ids: ids, Events: events})
	if err != nil {
		log.Fatal(err) // a zero name or policy: a wiring bug
	}

	cx := fw.ContextFor(fw.MustClientID("acme")).
		WithPermissions(fw.MustPermission("sales:orders:write"))
	done, err := placeOrder.Run(context.Background(), cx, PlaceOrder{Customer: "Ada"})
	if err != nil {
		log.Fatal(err) // always a *usecase.Error
	}
	if placed, ok := done.Event(); ok {
		fmt.Println("placed", placed.OrderID)
	}
}
