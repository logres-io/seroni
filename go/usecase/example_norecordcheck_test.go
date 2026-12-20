package usecase_test

import (
	"context"
	"fmt"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// CancelShipment is the command.
type CancelShipment struct {
	usecase.NoAuditData
	ShipmentID string
}

// CancelShipmentUseCase embeds NoRecordCheck: any shipment of the caller's client may be
// cancelled, and the declaration says so.
type CancelShipmentUseCase struct {
	usecase.NoValidation[CancelShipment]
	usecase.NoRecordCheck[CancelShipment, usecase.Loaded[Shipment]]
	Shipments ShipmentStore
}

// Authorize requires the write permission.
func (CancelShipmentUseCase) Authorize(_ context.Context, cx fw.Context, _ CancelShipment) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("logistics:shipments:write"))
}

// Load finds the shipment.
func (u CancelShipmentUseCase) Load(ctx context.Context, cx fw.Context, cmd usecase.Authorized[CancelShipment], db database.Conn) (usecase.Loaded[Shipment], bool, error) {
	return u.Shipments.Find(ctx, db, cx.Client(), cmd.Command().ShipmentID)
}

// WhenMissing is the NOT_FOUND error.
func (CancelShipmentUseCase) WhenMissing() *usecase.Error {
	return usecase.NotFound(usecase.MustErrorCode("SHIPMENT_NOT_FOUND"), "There is no such shipment.")
}

// Execute deletes the shipment.
func (u CancelShipmentUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[CancelShipment], s usecase.Loaded[Shipment], _ database.Conn) (*usecase.Plan[ShipmentCancelled], error) {
	ev := ShipmentCancelled{Meta: meta(cx, shipmentCancelled, s.Get().ID), ShipmentID: s.Get().ID}
	return usecase.NewPlan(ev, usecase.Delete(s, u.Shipments)), nil
}

// NoRecordCheck is embedded by a loaded use case with no record-level check; it permits every
// record. PlanLoadedAuthorizedOf runs all five phases without a runner, here against an in-memory
// store, so the missing-record path can be checked without a database.
func ExampleNoRecordCheck() {
	store := newMemStore(Shipment{ID: "shp_1", Destination: "Rotterdam"})
	uc := CancelShipmentUseCase{Shipments: store}
	ctx, cx := context.Background(), acmeAdmin()

	plan, err := usecase.PlanLoadedAuthorizedOf(ctx, cx, nil, uc, CancelShipment{ShipmentID: "shp_1"})
	if err != nil {
		fmt.Println(err)
		return
	}
	ev, _ := plan.Event()
	fmt.Println("cancel", ev.ShipmentID)

	_, err = usecase.PlanLoadedAuthorizedOf(ctx, cx, nil, uc, CancelShipment{ShipmentID: "shp_9"})
	fmt.Println(err)
	// Output:
	// cancel shp_1
	// NOT_FOUND SHIPMENT_NOT_FOUND: There is no such shipment.
}
