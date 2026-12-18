package process_test

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"seroni.logres.io/go/process"
)

// ShipmentState is the state data the process keeps for each shipment between events.
type ShipmentState struct {
	OrderID string `json:"orderId"`
	Carrier string `json:"carrier,omitempty"`
}

type orderPlaced struct {
	OrderID string `json:"orderId"`
}

type carrierPickedUp struct {
	OrderID string `json:"orderId"`
	Carrier string `json:"carrier"`
}

// shipmentProcess declares a process manager: states grouped in stages, event triggers that decide
// the next state, and the dispatch jobs it may emit. Build validates the whole graph (reachable
// states, a terminal state, a starting trigger) and generates the Mermaid diagram.
func shipmentProcess() (*process.Spec[ShipmentState], error) {
	b := process.Define[ShipmentState]("acme:shipping:shipment").
		Name("Shipment").
		Description("Follows an order from placement to pickup.").
		Stage("prepare", "Preparing").
		Stage("transit", "In transit").
		InitialState("awaiting-pickup").
		DispatchTarget("acme:shipping:book-carrier", "carriers").
		State("awaiting-pickup", "prepare", &process.StateTimeout{After: 48 * time.Hour, To: "lost", Label: "pickup overdue"}).
		State("in-transit", "transit", nil).
		Terminal("lost", process.OutcomeFailed).
		Terminal("delivered", process.OutcomeCompleted)

	process.OnEvent(b, "acme:sales:order:placed", process.TriggerConfig{
		WhenMissing:        process.StartIfMissing,
		Correlate:          []process.CorrelationDef{{Key: "order", Path: "$.orderId"}},
		AllowedNextStates:  []string{"awaiting-pickup"},
		EmitsDispatchCodes: []string{"acme:shipping:book-carrier"},
	}, func(ctx context.Context, inst process.TypedInstance[ShipmentState], ev orderPlaced) (*process.Decision[ShipmentState], error) {
		return process.GoTo("awaiting-pickup", ShipmentState{OrderID: ev.OrderID}).
			Dispatch("acme:shipping:book-carrier", map[string]string{"orderId": ev.OrderID}, "order-"+ev.OrderID).
			Attribute("order", ev.OrderID), nil
	})
	process.OnEvent(b, "acme:shipping:carrier:picked-up", process.TriggerConfig{
		From:              []string{"awaiting-pickup"},
		Correlate:         []process.CorrelationDef{{Key: "order", Path: "$.orderId"}},
		AllowedNextStates: []string{"in-transit"},
	}, func(ctx context.Context, inst process.TypedInstance[ShipmentState], ev carrierPickedUp) (*process.Decision[ShipmentState], error) {
		if inst.Key("order") != ev.OrderID {
			return process.Fail[ShipmentState]("ORDER_MISMATCH", "the pickup is for another order"), nil
		}
		// The event carries exactly the state's fields, so the new state is a conversion.
		return process.GoTo("in-transit", ShipmentState(ev)), nil
	})
	process.OnEvent(b, "acme:shipping:carrier:delivered", process.TriggerConfig{
		From:              []string{"in-transit"},
		Correlate:         []process.CorrelationDef{{Key: "order", Path: "$.orderId"}},
		AllowedNextStates: []string{"delivered"},
	}, func(ctx context.Context, inst process.TypedInstance[ShipmentState], ev carrierPickedUp) (*process.Decision[ShipmentState], error) {
		return process.GoTo("delivered", inst.Data), nil
	})
	return b.Build()
}

// Define starts a process specification; the Builder methods describe it and Build validates it. A
// graph the platform could not run (an unreachable state, no terminal state) is reported here, at
// start-up, as one error that lists every problem.
func ExampleDefine() {
	spec, err := shipmentProcess()
	if err != nil {
		panic(err)
	}
	fmt.Println(spec.Code(), "-", spec.Name())

	_, err = process.Define[ShipmentState]("acme:shipping:broken").Name("Broken").InitialState("start").
		State("start", "", nil).Build()
	fmt.Println(err)
	// Output:
	// acme:shipping:shipment - Shipment
	// invalid process spec: at least one terminal state is required; at least one trigger must use StartIfMissing
}

// Spec.HandleDecision answers one decision request the platform's coordinator sends: it finds the
// handler for the trigger event in the instance's state, runs it, and returns the wire response. Run
// it directly in a test to check a process without any infrastructure.
func ExampleSpec_HandleDecision() {
	spec, err := shipmentProcess()
	if err != nil {
		panic(err)
	}
	resp, err := spec.HandleDecision(context.Background(), process.DecisionRequest{
		ProtocolVersion: 1,
		ProcessCode:     "acme:shipping:shipment",
		Instance:        process.DecisionInstanceRef{ID: "pi_1", IsNew: true, Keys: map[string]string{}},
		Trigger: process.DecisionTriggerRef{
			Kind: "EVENT", EventType: "acme:sales:order:placed", Data: json.RawMessage(`{"orderId":"o-1"}`),
		},
	})
	if err != nil {
		panic(err)
	}
	fmt.Println(resp.Outcome, resp.NextState, string(resp.Data), resp.DispatchJobs[0].Code, resp.Attributes["order"])
	// Output: TRANSITION awaiting-pickup {"orderId":"o-1"} acme:shipping:book-carrier o-1
}

// The Decision constructors say what an event does to the instance: GoTo moves it (with its new state
// data), NoOp acknowledges, Defer asks for redelivery later, Fail ends it with a business error code.
// The fluent methods add what to do alongside: bind a correlation key, set a barrier flag, set a
// searchable attribute, emit a dispatch job, or override the state's timeout.
func ExampleGoTo() {
	d := process.GoTo("in-transit", ShipmentState{OrderID: "o-1", Carrier: "swift"}).
		BindKey("tracking", "TRK-9").
		SetFlag("picked-up").
		Attribute("carrier", "swift").
		Dispatch("acme:shipping:notify", map[string]string{"orderId": "o-1"}, "order-o-1").
		Timeout(72*time.Hour, "delivery overdue")
	resp, err := d.ToResponse()
	if err != nil {
		panic(err)
	}
	fmt.Println(resp.Outcome, resp.NextState, resp.BindKeys, resp.SetFlags, resp.Timeout.After)

	noop, _ := process.NoOp[ShipmentState]().ToResponse()
	fmt.Println(noop.Outcome)
	deferred, _ := process.Defer[ShipmentState](90*time.Second, "waiting for the order").ToResponse()
	fmt.Println(deferred.Outcome, deferred.DelaySeconds)
	failed, _ := process.Fail[ShipmentState]("NO_ADDRESS", "the order has no address").ToResponse()
	fmt.Println(failed.Outcome, failed.ErrorCode)
	// Output:
	// TRANSITION in-transit map[tracking:TRK-9] [picked-up] 72h
	// NO_OP
	// DEFER 90
	// FAIL NO_ADDRESS
}

// Spec.Mermaid is the deterministic stateDiagram-v2 drawing of the process, and GraphJSON its
// canonical graph for the platform. Both are what the catalog shows.
func ExampleSpec_Mermaid() {
	spec, err := shipmentProcess()
	if err != nil {
		panic(err)
	}
	graph, err := spec.GraphJSON()
	fmt.Println(spec.Mermaid() != "", len(graph) > 0, err)
	// Output: true true <nil>
}

// Registry collects the process definitions of an application, rejecting a duplicate code. Hand it to
// the platform module (logres.DeclareProcessManagers) to publish the diagrams.
func ExampleRegistry() {
	spec, err := shipmentProcess()
	if err != nil {
		panic(err)
	}
	reg := process.NewRegistry()
	if err := reg.Register(spec); err != nil {
		panic(err)
	}
	_, found := reg.Get("acme:shipping:shipment")
	fmt.Println(found, len(reg.Definitions()), reg.Register(spec) != nil)
	// Output: true 1 true
}

// TypedInstance.Key reads a correlation key bound to the instance, here inside a handler's view of
// the instance.
func ExampleTypedInstance_Key() {
	inst := process.TypedInstance[ShipmentState]{
		Raw: process.DecisionInstanceRef{Keys: map[string]string{"order": "o-1"}},
	}
	fmt.Println(inst.Key("order"), inst.Key("missing") == "")
	// Output: o-1 true
}

// Barrier joins parallel work: from the given state, once every flag in the list is set (with
// Decision.SetFlag), the instance moves on to the target state. Builder.ClientScoped restricts a
// process to the named clients and Builder.Scenario ties it to a scenario code.
func ExampleBuilder_Barrier() {
	b := process.Define[ShipmentState]("acme:shipping:consolidation").
		Name("Consolidation").
		Scenario("consolidate-orders").
		ClientScoped("acme", "globex").
		InitialState("collecting").
		State("collecting", "", nil).
		Terminal("ready", process.OutcomeCompleted).
		Barrier("collecting", []string{"packed", "labelled"}, "ready", "all items ready")
	_ = b
}
