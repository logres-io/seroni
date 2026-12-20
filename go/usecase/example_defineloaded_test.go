package usecase_test

import (
	"context"
	"fmt"
	"log"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// DispatchShipment is the command of a use case that works on one stored shipment.
type DispatchShipment struct {
	usecase.NoAuditData
	ShipmentID string
}

var (
	shipmentNotFound = usecase.MustErrorCode("SHIPMENT_NOT_FOUND")
	alreadyDispatch  = usecase.MustErrorCode("ALREADY_DISPATCHED")
)

// DispatchShipmentUseCase is a LoadedUseCase: after Authorize the runner calls Load, then
// AuthorizeLoaded, and Execute receives the record that was loaded and checked.
// Order in one attempt: Validate, Authorize, Load, AuthorizeLoaded, Execute.
type DispatchShipmentUseCase struct {
	usecase.NoValidation[DispatchShipment]
	Shipments ShipmentStore
}

// Authorize is the permission-level check; a caller refused here causes no read.
func (DispatchShipmentUseCase) Authorize(_ context.Context, cx fw.Context, _ DispatchShipment) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("logistics:shipments:write"))
}

// Load finds the record once per attempt. The repository filters by the Context's client, so
// another client's shipment is simply missing.
func (u DispatchShipmentUseCase) Load(ctx context.Context, cx fw.Context, cmd usecase.Authorized[DispatchShipment], db database.Conn) (usecase.Loaded[Shipment], bool, error) {
	return u.Shipments.Find(ctx, db, cx.Client(), cmd.Command().ShipmentID)
}

// WhenMissing is the error returned when Load finds nothing.
func (DispatchShipmentUseCase) WhenMissing() *usecase.Error {
	return usecase.NotFound(shipmentNotFound, "There is no such shipment.")
}

// AuthorizeLoaded is the record-level check: here, a rule about the record's state. A rule that
// must not reveal that the record exists would return WhenMissing() instead.
func (DispatchShipmentUseCase) AuthorizeLoaded(_ context.Context, _ fw.Context, _ usecase.Authorized[DispatchShipment], s usecase.Loaded[Shipment]) error {
	if s.Get().Dispatched {
		return usecase.BusinessRule(alreadyDispatch, "The shipment has already been dispatched.")
	}
	return nil
}

// Execute changes the loaded aggregate and plans an Update. Loaded.With keeps the client and the
// version the aggregate was read at, so a concurrent change makes the write conflict.
func (u DispatchShipmentUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[DispatchShipment], s usecase.Loaded[Shipment], _ database.Conn) (*usecase.Plan[ShipmentDispatched], error) {
	changed := s.Get()
	changed.Dispatched = true
	ev := ShipmentDispatched{Meta: meta(cx, shipmentDispatched, changed.ID), ShipmentID: changed.ID}
	return usecase.NewPlan(ev, usecase.Update(s.With(changed), u.Shipments)), nil
}

// DefineLoaded registers a use case that loads one record before it acts. Use it instead of
// Define when Execute starts with "find the aggregate": the runner does the Load once per
// attempt, ends a missing record with WhenMissing's error, and hands Execute the checked record.
func ExampleDefineLoaded() {
	var (
		r         *usecase.Runner
		shipments ShipmentStore
	)
	dispatch, err := usecase.DefineLoaded(r, usecase.MustName("dispatch-shipment"),
		DispatchShipmentUseCase{Shipments: shipments})
	if err != nil {
		log.Fatal(err) // a zero name, or a WhenMissing that returns nil
	}

	_, err = dispatch.Run(context.Background(), acmeAdmin(), DispatchShipment{ShipmentID: "shp_1"})
	if e, ok := usecase.AsError(err); ok && e.Kind() == usecase.KindNotFound {
		fmt.Println("no such shipment")
	}
}
