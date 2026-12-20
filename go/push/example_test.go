package push_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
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

// Declare runs at declaration time and states the topics the application's subscribers may use; it
// declares no migration set. Build, in the build function, needs only the database: a service does
// not host push streams (the Logres push gateway delivers), so push.driver is platform, which is
// its default, and Build takes no locks, no partitions and no authenticator. A push is a PUSH row of
// the application's outbox, and the topic rules and the ticket keys reach the gateway with the sync.
func ExampleDeclared_Build() {
	setup := func(app *fw.App, b *fw.Boot, db *database.DB) {
		pd := push.Declare(app)
		pd.Topic("shipping:board", push.Requires("shipping:shipment:read"))
		pd.Topic("shipping:driver:{principal}:jobs")

		build := func(ctx context.Context) (*push.Pushes, error) {
			return pd.Build(ctx, b, db, nil)
		}
		_ = build
	}
	_ = setup
}

// GatewaySync is what the application sends to the platform's push gateway: the declared topic
// rules and the JWKS of the public ticket keys. The flowcatalyst module sends it with `sync` and,
// when flowcatalyst.sync.on-boot is set, at start-up.
func ExamplePushes_GatewaySync() {
	describe := func(pushes *push.Pushes) {
		body := pushes.GatewaySync()
		for _, r := range body.Rules {
			fmt.Println(r.Pattern, r.Requires, r.Public)
		}
	}
	_ = describe
}

// A service is built on the platform driver, whose log and streams the gateway owns: its pushes are
// PUSH rows of its outbox, it serves no push route, and it has no cursor.
func ExamplePushes_UsesPlatform() {
	check := func(pushes *push.Pushes) {
		fmt.Println(pushes.UsesPlatform(), pushes.HasCursor(), pushes.Cursor() == "")
		fmt.Println(errors.Is(pushes.EndPrincipal(context.Background(), "usr_1"), push.ErrPlatformDriver))
	}
	_ = check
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

// TicketRoutes is the ticket endpoint of a browser front end, ready-made: POST /api/push/ticket
// with {"topics": [...]} answers {"ticket": "..."} for the topics the declared rules allow the
// caller. The application writes no endpoint; it declares the rules and mounts the table.
func ExamplePushes_TicketRoutes() {
	serve := func(b *fw.Boot, web *httpfw.Declared, pushes *push.Pushes, api *httpfw.Routes) (*httpfw.Server, error) {
		tickets, err := pushes.TicketRoutes() // push.TicketPrefix("/v1") for another prefix
		if err != nil {
			return nil, err
		}
		return httpfw.NewServer(b, web, []*httpfw.Routes{api, tickets})
	}
	_ = serve
}

// The plain mint checks nothing about who may read the topics. Use it only after an access check
// of the application's own that a rule cannot express, here "this caller may see this shipment";
// everywhere else mount TicketRoutes or call TicketUnderRules. Declare no rule that matches the
// topics minted this way: the gateway admits anyone a rule matches, whatever this check says.
func ExamplePushes_Ticket() {
	var pushes *push.Pushes
	maySee := func(ctx context.Context, cx fw.Context, shipment string) bool { return false } // the application's own check
	handler := func(w http.ResponseWriter, r *http.Request, cx fw.Context) error {
		shipment := r.PathValue("id")
		if !maySee(r.Context(), cx, shipment) {
			return httpfw.NotFound("No such shipment.")
		}
		ticket, err := pushes.Ticket(cx, "shipping:shipment:"+shipment)
		if err != nil {
			return err
		}
		w.Header().Set("Cache-Control", "no-store")
		return httpfw.JSON(w, 200, map[string]string{"ticket": ticket})
	}
	rt := httpfw.NewRoutes("tickets")
	rt.HandleContext("POST /api/shipments/{id}/ticket", handler)
}
