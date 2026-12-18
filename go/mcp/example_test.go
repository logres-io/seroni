package mcp_test

import (
	"fmt"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/mcp"
	"seroni.logres.io/go/ratelimit"
)

// ShipmentView is the response of the shipping operations.
type ShipmentView struct {
	ID     string `json:"id"`
	Status string `json:"status"`
}

var (
	read = fw.MustPermission("shipping:shipment:read")

	// GetShipmentOp is GET /api/shipments/{shipmentId}.
	GetShipmentOp = httpfw.Get[ShipmentView]("/api/shipments/{shipmentId}").
			ID("getShipment").Permission(read).Path(httpfw.Path[string]("shipmentId")).Build()
	// CancelShipmentOp is DELETE /api/shipments/{shipmentId}.
	CancelShipmentOp = httpfw.Delete[ShipmentView]("/api/shipments/{shipmentId}").
				ID("cancelShipment").Permission(fw.MustPermission("shipping:shipment:manage")).
				Path(httpfw.Path[string]("shipmentId")).Build()
)

// ToolFor names a typed operation the application already has as a tool an agent may call. The
// description is written for a model: what the tool does, when to use it and what it returns. A
// tool over a GET is read-only; any other method says what it does to data with Writes or
// Destructive (Idempotent for one that is safe to repeat).
func ExampleToolFor() {
	get := mcp.ToolFor(GetShipmentOp, "get_shipment", "Read one shipment by its id, with its status.")
	cancel := mcp.ToolFor(CancelShipmentOp, "cancel_shipment",
		"Cancel a shipment that has not left the depot. A cancelled shipment cannot be reopened.").Destructive()
	fmt.Println(get.Name(), cancel.Name())
	_ = mcp.ToolFor(GetShipmentOp, "get_shipment_again", "Same operation, idempotent mark.").Idempotent()
	// Output: get_shipment cancel_shipment
}

// Declare runs at declaration time with httpfw's declaration; the tools are operations the
// application declared too. Build, in the build function, needs the endpoint's rate limit. The
// endpoint is off unless mcp.enabled is true.
func ExampleDeclare() {
	setup := func(app *fw.App, web *httpfw.Declared, b *fw.Boot) {
		agents := mcp.Declare(app, web)
		agents.Instructions("shipping holds a client's shipments. Amounts are in cents.")
		agents.Version("1")
		agents.Tools(
			mcp.ToolFor(GetShipmentOp, "get_shipment", "Read one shipment by its id, with its status."),
			mcp.ToolFor(CancelShipmentOp, "cancel_shipment", "Cancel a shipment that has not left the depot.").Destructive(),
		)

		build := func(limiter ratelimit.Limiter) (*httpfw.Routes, error) {
			limit, err := ratelimit.Middleware(limiter, ratelimit.Principal())
			if err != nil {
				return nil, err
			}
			return agents.Build(b, mcp.Options{Limit: limit})
		}
		_ = build
	}
	_ = setup
}

// The endpoint's canonical URI is what a resource token carries as its audience: the scheme and
// host lower-cased, the default port and a lone "/" dropped.
func ExampleCanonicalResource() {
	uri, err := mcp.CanonicalResource("HTTPS://Shipping.Acme.Example:443/")
	fmt.Println(uri, err)
	_, err = mcp.CanonicalResource("https://shipping.acme.example/mcp?x=1")
	fmt.Println(err != nil)
	// Output:
	// https://shipping.acme.example <nil>
	// true
}
