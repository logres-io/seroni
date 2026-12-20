// Package logres connects an application built on the Go framework to the FlowCatalyst
// platform (the flowcatalyst contract, docs/contracts/flowcatalyst.md): the platform client as the application's service account, the
// definitions the application declares and the sync that pushes them, the flowcatalyst and outbox
// health checks, and the two receivers, for dispatch jobs and for scheduled-job firings, that run
// handlers as the application's service principal.
//
//	d := logres.Declare(app)                           // in main: settings, migration, the sync command
//	d.Definitions("orders").EventType("orders:sales:order:placed", "Order placed", "")
//
//	fc, err := logres.Build(ctx, b, d, logres.WithDatabases(dbs), logres.WithLocks(all))
//	logres.OnDispatch(fc.Receivers(), "orders:billing:invoice:paid", handler)
//	logres.OnJob(fc.Receivers(), billing.Export, exportHandler) // a declared usecase.JobType
//	routes, err := fc.Routes()                               // hand to httpfw.NewServer
//
// It is its own module, seroni.logres.io/go/logres, because it is the only
// part of the Go framework that imports the platform SDK (fcsdk): an application that never uses
// FlowCatalyst does not get fcsdk in its module graph. Types of fcsdk never appear in its
// signatures.
//
// Every setting of the module is configuration (logres.*, config-and-code contract section 3.5):
// flowcatalyst.* is the legacy spelling of each and is still read, with one warning per setting at
// start-up (section 8a). The module claims the components logres and flowcatalyst, so a misspelt key
// under either fails start-up listing the real ones. The module's id stays flowcatalyst.
package logres
