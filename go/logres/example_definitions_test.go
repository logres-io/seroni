package logres_test

import (
	"fmt"

	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
)

var orderPlaced = event.MustType("acme:sales:order:placed")

// Declare claims the flowcatalyst component and its settings, and gives the application a place to
// declare definitions. Call it in main, next to the other modules' Declare functions; the result is
// handed to Build later, in the build function.
func ExampleDeclare() {
	app := fw.New("orders")
	d := logres.Declare(app)
	// ... declare the other modules, then launch:
	// os.Exit(app.Launch(ctx, os.Args[1:], build(d)))
	_ = d
}

// Declared.Definitions shows every kind of definition an application tells the platform about, from
// one module ("sales"). They are validated together by Build, which reports every problem at once,
// and sent by the sync command. Each call returns the collector, so the declarations chain.
func ExampleDeclared_Definitions() {
	declare := func(d *logres.Declared) {
		defs := d.Definitions("sales")

		defs.EventType("acme:sales:order:shipped", "Order shipped", "An order left the warehouse.").
			EventTypeOf(orderPlaced, "Order placed", "A customer placed an order.").
			Permission("acme:sales:order:read", "Read orders").
			Permission("acme:sales:order:cancel", "Cancel orders").
			Role(logres.NewRole("clerk", "acme:sales:order:read").WithDisplayName("Sales clerk")).
			Connection("warehouse", "Warehouse system").
			DispatchPool(logres.DispatchPool{Code: "billing", Name: "Billing", RateLimit: 600, Concurrency: 5}).
			Subscription(logres.NewSubscription("bill-orders", "Bill placed orders", "/fc/dispatch", orderPlaced.String()).
				ViaConnection("warehouse").InPool("billing")).
			ScheduledJob(logres.NewScheduledJob("nightly-report", "Nightly order report", "0 0 2 * * *")).
			Process(logres.Process{
				Code: "acme:sales:fulfilment", Name: "Order fulfilment", DiagramType: "mermaid",
				Body: "flowchart LR\n  placed --> shipped",
			}).
			Docs("ordering", "# Ordering\n\nHow an order moves through sales.")
	}
	_ = declare
}

// Definitions.EventTypeOf declares the event type of a typed constant made with event.MustType, so
// the same constant names the type where events are written and where they are declared.
func ExampleDefinitions_EventTypeOf() {
	declare := func(d *logres.Declared) {
		d.Definitions("sales").EventTypeOf(orderPlaced, "Order placed", "A customer placed an order.")
	}
	_ = declare
}

// Definitions.ConnectionOf declares a connection with every member, including its description;
// Connection is the short form with a code and a name only. A subscription names its connection
// with ViaConnection.
func ExampleDefinitions_ConnectionOf() {
	declare := func(d *logres.Declared) {
		d.Definitions("sales").
			ConnectionOf(logres.Connection{Code: "warehouse", Name: "Warehouse system", Description: "Receives picking requests."}).
			Connection("billing", "Billing system")
	}
	_ = declare
}

// Definitions.DocsOf declares a documentation page with a title; Docs is the short form that takes
// only a slug (kebab-case) and its Markdown content.
func ExampleDefinitions_DocsOf() {
	declare := func(d *logres.Declared) {
		d.Definitions("sales").
			DocsOf(logres.Doc{Slug: "returns", Title: "Returns policy", Content: "# Returns\n\nWithin 30 days."}).
			Docs("ordering", "# Ordering")
	}
	_ = declare
}

// NewRole starts a role from its name (without the "app:" prefix, which the platform adds) and the
// permissions it grants. WithClientManaged lets a client's own administrators assign it.
func ExampleNewRole() {
	r := logres.NewRole("clerk", "acme:sales:order:read", "acme:sales:order:create").
		WithDisplayName("Sales clerk").
		WithDescription("Takes and reads orders.").
		WithClientManaged()
	fmt.Println(r.RoleName(), r.RolePermissions(), r.ClientManaged)
	// Output: clerk [acme:sales:order:read acme:sales:order:create] true
}

// NewSubscription delivers event types to a target: an absolute URL, or a path that resolves against
// the configured subscription-target-base-url. The With and Via methods return changed copies.
func ExampleNewSubscription() {
	s := logres.NewSubscription("bill-orders", "Bill placed orders", "/fc/dispatch",
		"acme:sales:order:placed", "acme:sales:order:amended").
		ViaConnection("billing").
		InPool("billing-pool").
		WithMode(logres.DeliverBlockOnError).
		WithDescription("Raises an invoice for each order.")
	fmt.Println(s.Code, s.EventTypes, s.ConnectionCode, s.DispatchPoolCode, s.Mode)
	// Output: bill-orders [acme:sales:order:placed acme:sales:order:amended] billing billing-pool BLOCK_ON_ERROR
}

// Subscription.ViaSharedConnection delivers through a shared connection, one that belongs to no
// single application, instead of this application's own (ViaConnection).
func ExampleSubscription_ViaSharedConnection() {
	s := logres.NewSubscription("notify", "Notify", "https://hooks.acme.example/orders", "acme:sales:order:placed").
		ViaSharedConnection("shared-webhooks").
		WithMode(logres.DeliverImmediate)
	fmt.Println(s.ConnectionCode, s.SharedConnection)
	// Output: shared-webhooks true
}

// NewScheduledJob starts a job with six-field crons (seconds first). The methods return copies:
// time zone, completion tracking, concurrency, a JSON payload sent with each firing, a target, a
// per-firing timeout and the number of delivery attempts.
func ExampleNewScheduledJob() {
	j := logres.NewScheduledJob("nightly-report", "Nightly order report", "0 0 2 * * *", "0 0 14 * * MON").
		InZone("Africa/Johannesburg").
		Tracking(true).
		AllowingConcurrent(false).
		WithPayload(map[string]any{"scope": "all"}).
		Targeting("/fc/scheduled-jobs").
		WithTimeout(600).
		WithDeliveryAttempts(3)
	fmt.Println(j.Code, j.Crons, j.Timezone, j.TracksCompletion, j.TimeoutSeconds, j.DeliveryMaxAttempts)
	// Output: nightly-report [0 0 2 * * * 0 0 14 * * MON] Africa/Johannesburg true 600 3
}
