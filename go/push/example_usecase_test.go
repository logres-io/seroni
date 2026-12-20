package push_test

import (
	"context"
	"fmt"
	"time"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/push"
	"seroni.logres.io/go/usecase"
)

// Shipment is the aggregate the use case creates.
type Shipment struct{ ID, Destination string }

// AuditEntity names the aggregate for the audit row.
func (s Shipment) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Shipment", ID: s.ID} }

// ShipmentBooked is the event the use case emits.
type ShipmentBooked struct {
	Meta       event.Metadata `json:"-"`
	ShipmentID string         `json:"shipmentId"`
}

// Metadata returns the event's metadata.
func (e ShipmentBooked) Metadata() event.Metadata { return e.Meta }

// BookShipment is the command.
type BookShipment struct {
	usecase.NoAuditData
	ID, Destination string
}

// shipmentTable stands in for the application's repository; the use case only inserts.
type shipmentTable struct{}

func (shipmentTable) Insert(context.Context, *database.Tx, fw.ClientID, Shipment) error { return nil }

// BookShipmentUseCase books a shipment and tells the browsers following it.
type BookShipmentUseCase struct {
	usecase.NoValidation[BookShipment]
	Shipments usecase.Inserter[Shipment]
}

// Authorize requires the permission to manage shipments.
func (BookShipmentUseCase) Authorize(_ context.Context, cx fw.Context, _ BookShipment) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("shipping:shipment:manage"))
}

// Execute plans the insert and, in the same plan, the push. The topic is one the application
// declared with push.Declared.Topic("shipping:shipment:{id}", ...). The runner checks only that the
// topic is well formed, not that a rule covers it, so the pattern and this string agree by
// convention.
func (u BookShipmentUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[BookShipment], _ database.Conn) (*usecase.Plan[ShipmentBooked], error) {
	c := cmd.Command()
	booked := ShipmentBooked{
		Meta: event.New(cx, event.Fields{
			EventID: "evt_1", Type: event.MustType("acme:shipping:shipment:booked"), SubjectID: c.ID,
			Time: time.Date(2026, 12, 1, 9, 0, 0, 0, time.UTC),
		}),
		ShipmentID: c.ID,
	}
	// NewPush validates now, so a bad topic or payload is an error of Execute, not of the commit.
	msg, err := usecase.NewPush("shipping:shipment:"+c.ID, "shipment.booked",
		map[string]any{"status": "BOOKED", "destination": c.Destination})
	if err != nil {
		return nil, err
	}
	return usecase.NewPlan(booked, usecase.Insert(usecase.NewFresh(cx, Shipment{ID: c.ID, Destination: c.Destination}), u.Shipments)).
		Push(msg), nil
}

// A push sent from inside a use case: declare the topic's rule once with Declared.Topic, then build
// the message with usecase.NewPush and attach it with Plan.Push. It is written in the plan's
// transaction, so subscribers hear of the shipment only if it was committed. Planning is a value,
// so this example builds the plan and needs no database.
func ExampleDeclared_Topic_usecase() {
	pd := push.Declare(fw.New("shipping"))
	pd.Topic("shipping:shipment:{id}", push.Requires("shipping:shipment:read"))

	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("shipping:shipment:manage"))
	plan, err := usecase.PlanAuthorizedOf(context.Background(), cx, nil,
		BookShipmentUseCase{Shipments: shipmentTable{}}, BookShipment{ID: "shp_1", Destination: "Rotterdam"})
	if err != nil {
		fmt.Println(err)
		return
	}
	ev, ok := plan.Event()
	fmt.Println(ev.ShipmentID, ok)

	_, err = usecase.NewPush("shipment", "shipment.booked", map[string]any{}) // a topic needs the application and a segment
	fmt.Println(err != nil)
	// Output:
	// shp_1 true
	// true
}
