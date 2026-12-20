package usecase_test

import (
	"context"
	"fmt"
	"strings"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/usecase"
)

// BookShipment is the command. Implementing AuditData puts these fields in the audit row.
type BookShipment struct {
	ShipmentID  string
	Destination string
}

// AuditData lists the command fields recorded in the audit row.
func (c BookShipment) AuditData() []usecase.AuditField {
	return []usecase.AuditField{usecase.Field("destination", c.Destination)}
}

var destinationRequired = usecase.MustErrorCode("DESTINATION_REQUIRED")

// BookShipmentUseCase has a real Validate: it checks the shape of the command without loading
// anything, so a malformed command is refused before any read.
type BookShipmentUseCase struct{ Shipments ShipmentStore }

// Validate returns a VALIDATION error (HTTP 400) to refuse; nil to continue.
func (BookShipmentUseCase) Validate(_ context.Context, _ fw.Context, cmd BookShipment) error {
	if strings.TrimSpace(cmd.Destination) == "" {
		return usecase.Validation(destinationRequired, "A shipment needs a destination.").
			WithDetails(map[string]string{"field": "destination"})
	}
	return nil
}

// Authorize runs after Validate, so it sees a command that has passed it.
func (BookShipmentUseCase) Authorize(_ context.Context, cx fw.Context, _ BookShipment) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("logistics:shipments:write"))
}

// Execute plans the new shipment.
func (u BookShipmentUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[BookShipment], _ database.Conn) (*usecase.Plan[ShipmentBooked], error) {
	c := cmd.Command()
	booked := ShipmentBooked{Meta: meta(cx, shipmentBooked, c.ShipmentID), ShipmentID: c.ShipmentID, Destination: c.Destination}
	shipment := Shipment{ID: c.ShipmentID, Destination: c.Destination}
	return usecase.NewPlan(booked, usecase.Insert(usecase.NewFresh(cx, shipment), u.Shipments)), nil
}

// UseCase is the interface every use case implements: Validate, Authorize and Execute. This one
// has a real Validate. PlanAuthorizedOf runs the phases without a runner or a database, which is
// how a unit test exercises the rules alone.
func ExampleUseCase() {
	uc := BookShipmentUseCase{Shipments: newMemStore()}
	cx := acmeAdmin()
	ctx := context.Background()

	_, err := usecase.PlanAuthorizedOf(ctx, cx, nil, uc, BookShipment{ShipmentID: "shp_1"})
	if e, ok := usecase.AsError(err); ok {
		fmt.Println(e.Kind(), e.Code(), e.Status(), e.Message(), e.Details())
	}

	plan, err := usecase.PlanAuthorizedOf(ctx, cx, nil, uc, BookShipment{ShipmentID: "shp_1", Destination: "Rotterdam"})
	if err != nil {
		fmt.Println(err)
		return
	}
	booked, _ := plan.Event()
	fmt.Println(booked.ShipmentID, booked.Destination)
	// Output:
	// VALIDATION DESTINATION_REQUIRED 400 A shipment needs a destination. map[field:destination]
	// shp_1 Rotterdam
}
