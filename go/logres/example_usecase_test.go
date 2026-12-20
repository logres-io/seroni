package logres_test

import (
	"context"
	"fmt"
	"log/slog"

	"seroni.logres.io/go/database"
	"seroni.logres.io/go/event"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/logres"
	"seroni.logres.io/go/usecase"
)

// Shipment is the aggregate the use cases create.
type Shipment struct{ ID, OrderID string }

// AuditEntity names the aggregate for the audit row.
func (s Shipment) AuditEntity() usecase.Entity { return usecase.Entity{Type: "Shipment", ID: s.ID} }

// ShipmentPacked is the event the use cases emit.
type ShipmentPacked struct {
	Meta       event.Metadata `json:"-"`
	ShipmentID string         `json:"shipmentId"`
}

// Metadata returns the event's metadata.
func (e ShipmentPacked) Metadata() event.Metadata { return e.Meta }

// PackShipment is the command, made from the delivery's data.
type PackShipment struct {
	usecase.NoAuditData
	OrderID string
}

// OrderPaid is the data of the acme:sales:order:paid event.
type OrderPaid struct {
	OrderID string `json:"orderId"`
}

// ShipmentLabel is the payload of the acme:warehouse:shipment-label job.
type ShipmentLabel struct {
	ShipmentID string `json:"shipmentId"`
}

// PrintLabel is the job type of the label job: the use case sends it, and a handler registered with
// logres.OnJob(fc.Receivers(), PrintLabel, ...) receives it as a ShipmentLabel.
var PrintLabel = usecase.MustJobType[ShipmentLabel]("acme:warehouse:shipment-label")

// PackShipmentUseCase packs a shipment for a paid order.
type PackShipmentUseCase struct {
	usecase.NoValidation[PackShipment]
	Shipments usecase.Repository[Shipment, string]
	Ids       *fw.Ids
	Events    *event.Factory
	// Target is Platform.DispatchTarget("billing"), asked once in the build function.
	Target string
}

// Authorize lets only a service run it: a delivery has no user, and a receiver's Context carries the
// service principal, which holds no permissions, so RequireService is the check (Require cannot be).
func (PackShipmentUseCase) Authorize(_ context.Context, cx fw.Context, _ PackShipment) (usecase.Grant, error) {
	return usecase.RequireService(cx)
}

// Execute plans the insert, the event and a follow-up job for the same service.
func (u PackShipmentUseCase) Execute(_ context.Context, cx fw.Context, cmd usecase.Authorized[PackShipment], _ *database.DB) (*usecase.Plan[ShipmentPacked], error) {
	s := Shipment{ID: u.Ids.Generate(), OrderID: cmd.Command().OrderID}
	ev := ShipmentPacked{Meta: u.Events.Metadata(cx, event.MustType("acme:warehouse:shipment:packed"), s.ID), ShipmentID: s.ID}
	plan := usecase.NewPlan(ev, usecase.Insert(usecase.NewFresh(cx, s), u.Shipments))
	if u.Target == "" {
		return plan, nil
	}
	job, err := PrintLabel.Job(u.Target, ShipmentLabel{ShipmentID: s.ID})
	if err != nil {
		return nil, err
	}
	return plan.Dispatch(job), nil
}

// A dispatch handler that runs a use case inside Once: Once makes the delivery's idempotency record
// and the use case's writes, its events and its audit row one transaction, so a redelivery of the
// same job finds the record and does nothing. The use case is run with RunJoined, handed Once's
// transaction; Run would open a second transaction, which the record would not cover. A use case
// failure that no retry can fix is answered with Reject; any other error is returned, which the
// platform retries.
func ExampleOnce_usecase() {
	register := func(fc *logres.Platform, db *database.DB, packShipment *usecase.Defined[PackShipment, ShipmentPacked]) error {
		return logres.OnDispatch(fc.Receivers(), "acme:sales:order:paid",
			func(ctx context.Context, cx fw.Context, d logres.Delivery[OrderPaid]) (logres.DispatchResult, error) {
				if !d.HasData || d.Data.OrderID == "" {
					return logres.Reject{Reason: "the order has no id"}, nil
				}
				res, err := logres.Once(ctx, d.Meta, db, "pack-shipment", func(ctx context.Context, tx *database.Tx) (string, error) {
					done, err := packShipment.RunJoined(ctx, cx, PackShipment{OrderID: d.Data.OrderID}, tx)
					if err != nil {
						return "", err
					}
					packed, _ := done.Event()
					return packed.ShipmentID, nil
				})
				if ue, ok := usecase.AsError(err); ok && ue.Kind() != usecase.KindInternal && ue.Kind() != usecase.KindConflict {
					return logres.Reject{Reason: ue.Code()}, nil // a rule refused it: a retry would be refused too
				}
				if err != nil {
					return nil, err // transient (a conflict, the database): the platform retries
				}
				if id, ran := res.Value(); ran {
					slog.InfoContext(ctx, "shipment packed", "shipment", id)
				}
				return logres.Ack{}, nil
			})
	}
	_ = register
}

// A scheduled job handler runs a use case once per client: the firing's own Context is the
// platform's, so the handler runs the use case for each client with that client's Context
// (fw.EachClient), and one client's failure does not stop the others. The framework holds the
// overlap lock around the run, so one replica works at a time.
func ExampleReceivers_OnScheduledJob_usecase() {
	register := func(fc *logres.Platform, clients func(context.Context) ([]fw.ClientID, error),
		packShipment *usecase.Defined[PackShipment, ShipmentPacked], log *slog.Logger,
	) error {
		return fc.Receivers().OnScheduledJob("pack-paid-orders", logres.JobOptions{},
			func(ctx context.Context, cx fw.Context, f *logres.Firing) (logres.JobResult, error) {
				ids, err := clients(ctx)
				if err != nil {
					return nil, err
				}
				var packed, failed int
				for _, r := range fw.EachClient(ctx, log, cx, ids, func(ctx context.Context, cx fw.Context) (bool, error) {
					done, err := packShipment.Run(ctx, cx, PackShipment{OrderID: "next"})
					return done.Changed(), err
				}) {
					switch {
					case r.Failed():
						failed++ // EachClient logged why
					case r.Value:
						packed++
					}
				}
				f.Log(logres.LogInfo, fmt.Sprintf("packed %d, failed %d", packed, failed))
				if failed > 0 {
					return logres.Failure{Message: fmt.Sprintf("%d clients failed", failed)}, nil
				}
				return logres.Success{Value: map[string]int{"packed": packed}}, nil
			})
	}
	_ = register
}

// Platform.DispatchTarget is asked once, in the build function, and handed to the use case as a
// value: the use case builds a job with usecase.NewDispatchJob and adds it with Plan.Dispatch, and
// the platform delivers it to the endpoint registered under that name. The use case does not depend
// on the platform module.
func ExamplePlatform_DispatchTarget_usecase() {
	build := func(r *usecase.Runner, fc *logres.Platform, shipments usecase.Repository[Shipment, string],
		ids *fw.Ids, events *event.Factory,
	) (*usecase.Defined[PackShipment, ShipmentPacked], error) {
		target, err := fc.DispatchTarget("warehouse") // fails without flowcatalyst.subscription-target-base-url
		if err != nil {
			return nil, err
		}
		return usecase.Define(r, usecase.MustName("pack-shipment"),
			PackShipmentUseCase{Shipments: shipments, Ids: ids, Events: events, Target: target})
	}
	_ = build
}
