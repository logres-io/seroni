package usecase_test

import (
	"context"
	"fmt"
	"log"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// MarkDispatched is idempotent: marking a dispatched shipment again changes nothing.
type MarkDispatched struct {
	usecase.NoAuditData
	ShipmentID string
}

// MarkDispatchedUseCase answers NoChangeBecause when there is nothing to do.
type MarkDispatchedUseCase struct {
	usecase.NoValidation[MarkDispatched]
	Shipments ShipmentStore
}

// Authorize is open.
func (MarkDispatchedUseCase) Authorize(context.Context, fw.Context, MarkDispatched) (usecase.Grant, error) {
	return usecase.Public(), nil
}

// Execute loads the shipment and, when it is already dispatched, returns a no-change plan: the
// runner begins no transaction and writes no aggregate, event or audit row.
func (u MarkDispatchedUseCase) Execute(ctx context.Context, cx fw.Context, cmd usecase.Authorized[MarkDispatched], db database.Conn) (*usecase.Plan[ShipmentDispatched], error) {
	id := cmd.Command().ShipmentID
	loaded, found, err := u.Shipments.Find(ctx, db, cx.Client(), id)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, usecase.NotFound(usecase.MustErrorCode("SHIPMENT_NOT_FOUND"), "There is no such shipment.")
	}
	if loaded.Get().Dispatched {
		return usecase.NoChangeBecause[ShipmentDispatched]("already dispatched"), nil
	}
	changed := loaded.Get()
	changed.Dispatched = true
	ev := ShipmentDispatched{Meta: meta(cx, shipmentDispatched, id), ShipmentID: id}
	return usecase.NewPlan(ev, usecase.Update(loaded.With(changed), u.Shipments)), nil
}

// NoChangeBecause is the plan of an idempotent no-op with a reason the caller can read back
// (NoChange is the same without one). A no-change run succeeds: Committed.Changed is false and
// there is no event to read.
func ExampleNoChangeBecause() {
	store := newMemStore(Shipment{ID: "shp_1", Destination: "Rotterdam", Dispatched: true})
	plan, err := usecase.PlanAuthorizedOf(context.Background(), acmeAdmin(), nil,
		MarkDispatchedUseCase{Shipments: store}, MarkDispatched{ShipmentID: "shp_1"})
	if err != nil {
		log.Fatal(err)
	}
	_, hasEvent := plan.Event()
	fmt.Println(plan.IsNoChange(), hasEvent)
	// Output: true false
}

// Run reports a no-change outcome as a success with Changed false; NoChangeReason is the reason
// the use case gave.
func ExampleCommitted_NoChangeReason() {
	var (
		r         *usecase.Runner
		shipments ShipmentStore
	)
	mark, err := usecase.Define(r, usecase.MustName("mark-dispatched"), MarkDispatchedUseCase{Shipments: shipments})
	if err != nil {
		log.Fatal(err)
	}
	done, err := mark.Run(context.Background(), acmeAdmin(), MarkDispatched{ShipmentID: "shp_1"})
	if err != nil {
		log.Fatal(err)
	}
	if !done.Changed() {
		fmt.Println("nothing to do:", done.NoChangeReason())
	}
}
