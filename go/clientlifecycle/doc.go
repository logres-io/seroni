// Package clientlifecycle is the framework's half of the client lifecycle (tenant-lifecycle
// contract): the registry of the clients an application serves (fw_clients), filled from what the
// platform says about each client; the gate that stops a request or a delivery for a client that
// is not ACTIVE; the hooks an application registers for onboarding, suspension, return, export and
// purge; and the offboarding, which exports the client's data, waits for the announced date with a
// durable timer, claims the offboarding on the platform, purges as a long-running operation (the
// client's data key destroyed with the data-protection module, the application's rows, the
// framework's per-client rows and the client's objects), records the proof (fw_client_purges) and
// reports it to the platform.
//
// Only an offboarding the platform announced leads to a purge: a client that is disabled,
// deactivated or deleted is held, never erased.
//
// Wiring, in the build function after the database, the use-case runner and the long-run module:
//
//	cl := clientlifecycle.Declare(app, web, clientlifecycle.ExportPermission(exportPerm))
//	registry, err := cl.Build(ctx, b, db, runner, runs,
//		clientlifecycle.ExportStore(stores, "exports"), clientlifecycle.WithProtector(protector))
//	clientlifecycle.OnOnboard(registry, "welcome", welcome)
//	clientlifecycle.OnPurge(registry, "tickets", deleteTickets)
//	logres.ServeClientLifecycle(platform, registry) // the announcements, timers and the gate of deliveries
//	authModule.GateClients(registry.Check)                // the gate of requests
//
// Package clientlifecycletest stands in for the platform in an application's tests.
package clientlifecycle
