package push_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"seroni.logres.io/go/auth"
	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/locks"
	"seroni.logres.io/go/partitions"
	"seroni.logres.io/go/push"
)

// New checks a push before it is written: a topic {application}:{segment}(:{segment})*, a type
// in dotted lower-case words and data that is a JSON object. The data is marshalled, with map keys
// sorted, unless it is already JSON text.
func ExampleNew() {
	p, err := push.New("shipping:shipment:s-1", "shipment.dispatched",
		map[string]any{"status": "DISPATCHED", "carrier": "dhl"})
	fmt.Println(p.Topic(), p.Type(), p.Data(), err)

	_, err = push.New("shipment", "shipment.dispatched", map[string]any{})
	var invalid *push.InvalidPushError
	fmt.Println(errors.As(err, &invalid), push.CheckTopic("shipping:order:o-1"), push.CheckType("Bad Type") != nil)
	// Output:
	// shipping:shipment:s-1 shipment.dispatched {"carrier":"dhl","status":"DISPATCHED"} <nil>
	// true <nil> true
}

// A rule says who may subscribe to a topic pattern: {principal} must be the caller's principal,
// {client} the caller's client, and Requires adds permissions. A rule with neither {principal}
// nor Requires is refused unless it is made public on purpose with NewPublicRule.
func ExampleNewRule() {
	_, err := push.NewRule("shipping:shipment:{id}", push.Requires("shipping:shipment:read"))
	fmt.Println(err)
	_, err = push.NewRule("shipping:shipment:{id}")
	fmt.Println(errors.Is(err, push.ErrOpenRule))
	_, err = push.NewRule("shipping:driver:{principal}:jobs")
	fmt.Println(err)
	_, err = push.NewPublicRule("shipping:announcements")
	fmt.Println(err)
	// Output:
	// <nil>
	// true
	// <nil>
	// <nil>
}

// Declare runs at declaration time and states the topics the application's subscribers may use;
// Build, in the build function, needs the database, the locks and the log's partitions (the
// default PostgreSQL log is a table partitioned by day), and Authenticate names how a subscribe
// request signs in. The routes are served beside the application's own.
func ExampleDeclared_Build() {
	setup := func(app *fw.App, web *httpfw.Declared, b *fw.Boot, db *database.DB, lk *locks.Locks, parts *partitions.Partitions, module *auth.Module) {
		pd := push.Declare(app)
		pd.Topic("shipping:shipment:{id}", push.Requires("shipping:shipment:read"))
		pd.Topic("shipping:driver:{principal}:jobs")

		build := func(ctx context.Context) (*httpfw.Server, error) {
			pushes, err := pd.Build(ctx, b, db, lk,
				push.LogPartitions(parts), push.Authenticate(push.AuthModule(module)), push.BasePath("/api"))
			if err != nil {
				return nil, err
			}
			return httpfw.NewServer(b, web, []*httpfw.Routes{module.Routes(), pushes.Routes()},
				httpfw.WithResolver(module.Resolver()))
		}
		_ = build
	}
	_ = setup
}

// Publish writes the push in the transaction of the change it announces, so it is sent only if
// that transaction commits; PublishAlone is for a push with no change of its own.
func ExamplePushes_PublishAlone() {
	announce := func(ctx context.Context, pushes *push.Pushes, cx fw.Context) { // cx is the client the push is for
		p, err := push.New("shipping:shipment:s-1", "shipment.dispatched", map[string]any{"status": "DISPATCHED"})
		if err != nil {
			return
		}
		_ = pushes.PublishAlone(ctx, cx, p)
	}
	_ = announce
}

// Ticket gives a browser a short-lived token for the topics it may follow, to open the event
// stream with when it cannot send its own credentials; the handler authorises the topics first.
func ExamplePushes_Ticket() {
	var pushes *push.Pushes
	handler := func(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
		ticket, err := pushes.Ticket(cx, "shipping:shipment:s-1")
		if err != nil {
			return err
		}
		return httpfw.JSON(w, 200, map[string]string{"ticket": ticket})
	}
	rt := httpfw.NewRoutes("tickets")
	rt.HandleContext("GET /api/shipments/s-1/ticket", handler)
}

// Watch follows topics in-process, with the same client isolation and limits as a stream: a
// server-side consumer, such as a page that keeps itself current, rather than a browser.
func ExamplePushes_Watch() {
	follow := func(ctx context.Context, pushes *push.Pushes, cx fw.Context) {
		err := pushes.Watch(ctx, cx, []string{"shipping:shipment:s-1"}, func(e push.Entry) error {
			fmt.Println(e.Type, e.Data)
			return nil
		}, push.OnOpen(func() { fmt.Println("watching") }))
		_ = err
	}
	_ = follow
}
