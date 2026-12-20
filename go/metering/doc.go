// Package metering is the framework's half of metering (docs/contracts/metering.md): meters
// declared in code and synced to the platform, usage recorded by a use case as a USAGE outbox row
// (committed with the change that caused it, counted once), and the advisory quota check against
// the platform, cached in the process, with what happens when the platform cannot be asked chosen
// at each check.
//
// The count every replica of every service shares, the quotas an operator sets per client and the
// statement of what a client used are the platform's: this package records and asks, it never
// counts. The platform stops at the statement: there are no prices here.
//
//	var ShipmentsDispatched = metering.NewMeter("orders:fulfilment:shipment:dispatched", "count",
//		"Shipments dispatched", "One per shipment handed to a carrier.")
//
//	declared := metering.Declare(app, ShipmentsDispatched)
//	// in the build function, after logres.Build:
//	meters, err := metering.Build(ctx, b, declared, metering.WithPlatform(logres.Metering(platform, declared)),
//		metering.WithDatabase(db), metering.WithLocks(locks))
//
//	// in a use case's Execute:
//	rec, err := meters.Record(cx, ShipmentsDispatched, 1, metering.Reference(shipmentID))
//	...
//	return usecase.NewPlan(dispatched, usecase.Update(loaded, repo), rec), nil
//
// A USAGE row the platform refuses is a bug in the application. The platform's outbox processor
// keeps it in the outbox, refused; with the platform driver a loop of this package
// (metering.refusals.interval) counts each such row once in fw_usage_refused_total{meter,code} and
// logs one ERROR line for it, marking the row in its headers column and changing nothing the
// platform wrote.
//
// It works end to end only against a platform with its half deployed (the USAGE outbox item, the
// usage batch and check endpoints, meters as a synced category): an older platform's outbox
// processor fails a USAGE row.
package metering
