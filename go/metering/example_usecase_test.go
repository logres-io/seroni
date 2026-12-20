package metering_test

import (
	"context"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/metering"
	"seroni.logres.io/go/usecase"
)

// ParcelsBooked is the meter the use case records on.
var ParcelsBooked = metering.NewMeter("orders:parcel:booked", "count", "Parcels booked", "One per parcel booked.")

// Parcel is the aggregate the use case creates.
type Parcel struct{ ID, Destination string }

// AuditEntity names the aggregate for the audit row.
func (p Parcel) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Parcel", ID: p.ID} }

// ParcelBooked is the event the use case emits.
type ParcelBooked struct {
	Meta     event.Metadata `json:"-"`
	ParcelID string         `json:"parcelId"`
}

// Metadata returns the event's metadata.
func (e ParcelBooked) Metadata() event.Metadata { return e.Meta }

// BookParcel is the command.
type BookParcel struct {
	usecase.NoAuditData
	Destination string
}

// BookParcelUseCase books a parcel and counts it against the client's quota.
type BookParcelUseCase struct {
	usecase.NoValidation[BookParcel]
	Parcels usecase.Repository[Parcel, string]
	Meters  *metering.Meters
	Ids     *fw.Ids
	Events  *event.Factory
}

// Authorize requires the permission to book parcels.
func (BookParcelUseCase) Authorize(_ context.Context, cx fw.Context, _ BookParcel) (usecase.Grant, error) {
	return usecase.Require(cx, fw.MustPermission("orders:parcel:book"))
}

// Execute plans the insert, the event and the usage record. Record returns the step and an error
// for a bug (an undeclared meter, a quantity out of range), which Execute returns as it is.
// The USAGE row is written in the plan's transaction, so the parcel is counted exactly when it was
// booked, and once. A refusal by quota is not decided here: check before the work, with Meters.Check.
func (u BookParcelUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[BookParcel], _ database.Conn) (*usecase.Plan[ParcelBooked], error) {
	parcel := Parcel{ID: u.Ids.Generate(), Destination: cmd.Command().Destination}
	usage, err := u.Meters.Record(cx, ParcelsBooked, 1, metering.Reference(parcel.ID))
	if err != nil {
		return nil, err
	}
	ev := ParcelBooked{Meta: u.Events.Metadata(cx, event.MustType("acme:orders:parcel:booked"), parcel.ID), ParcelID: parcel.ID}
	return usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, parcel), u.Parcels), usage), nil
}

// Recording usage from a use case: Meters.Record returns a plan step, so the USAGE row commits with
// the change that caused it. A use case that changes nothing (usecase.NoChange) records nothing.
func ExampleMeters_Record_usecase() {
	var (
		r       *usecase.Runner
		parcels usecase.Repository[Parcel, string]
		meters  *metering.Meters
		ids     *fw.Ids
		events  *event.Factory
	)
	bookParcel, err := usecase.Define(r, usecase.MustName("book-parcel"),
		BookParcelUseCase{Parcels: parcels, Meters: meters, Ids: ids, Events: events})
	if err != nil {
		return
	}
	cx := fw.ContextFor(fw.MustClientID("acme")).WithPermissions(fw.MustPermission("orders:parcel:book"))
	_, _ = bookParcel.Run(context.Background(), cx, BookParcel{Destination: "Rotterdam"})
}
