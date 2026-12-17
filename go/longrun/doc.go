// Package longrun runs work that takes minutes (an export, an import, a bulk change) outside the
// request that asked for it, in bounded steps that survive a restart (long-running operations
// contract). The work is described by a record, a run, in the table fw_long_runs: its state, its
// progress, its result or its error, for one client.
//
// A run is started by one plan step of a use case, so the record and the dispatch job that runs it
// commit with the change that asked for them. The platform delivers the job to the application's own
// named dispatch endpoint; the handler loads the record, runs one step at a time, each in a
// transaction that also saves the checkpoint, and hands over to a follow-up job when a delivery has
// gone on long enough. There is no in-process timer, no loop that polls the table for work and no
// workflow engine.
//
// When a run ends, the worker writes the event {application}:long-run:run:ended ([Ended]) with the
// change, for whoever wants to react. A slow repair loop ([Runs.Repair], longrun.repair-interval)
// ends a run that nothing ended at its deadline because the platform lost its jobs; it finds
// nothing in normal operation. Without the platform, when APP_ENV is local or test, the module can
// deliver the jobs itself ([WithLocalDelivery]).
//
//	var Export = longrun.NewKind[ExportParams, ExportCheckpoint, ExportResult]("orders-export")
//
//	runs := longrun.Declare(app, web)                                  // in main
//	parts, err := partitions.Build(ctx, b, pd, dbs,                    // in build, after Migrate
//		partitions.WithTable(longrun.Table(partitions.DropAfter(90*24*time.Hour))))
//	built, err := runs.Build(ctx, b, db, parts)
//	err = longrun.Handle(built, Export, exportStep)                    // the work of the kind
//	err = logres.ServeLongRuns(platform, built)                  // the receiving half
//
// In a use case's Execute:
//
//	started, err := longrun.Start(runs, cx, Export, ExportParams{From: from})
//	return usecase.NewPlan(requested, started.Step()), nil
//
// The core module does not import the FlowCatalyst module: this package knows nothing of HTTP
// deliveries. [Runs.Deliver] takes a decoded payload and a Context and says what to answer;
// logres.ServeLongRuns registers it on the endpoint.
package longrun
