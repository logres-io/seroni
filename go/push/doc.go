// Package push sends small messages to browsers, apps and field devices listening over
// server-sent events (push contract, docs/contracts/push.md).
//
// A service does not host push streams (push contract section 18, ruling 2026-12-18). Its push is
// a PUSH row of its outbox, written in the same transaction as the change it announces
// (usecase.Push in a use case, [Pushes.Publish] outside one), so it is sent only if that
// transaction commits; the platform's outbox processor hands the row to the Logres push gateway,
// which holds the log, serves the streams and applies the application's topic rules. The service
// declares the rules ([Declared.Topic]), mints the tickets that grant topics and syncs its rules
// and the public ticket keys to the gateway ([Pushes.GatewaySync], sent by the flowcatalyst
// module). Its push.driver is platform, the default; postgres or redis fails the
// start-up, and the settings of a host are ignored with one warning.
//
//	pd := push.Declare(app)                                       // in main: settings and rules
//	pd.Topic("fulfil:order:{id}", push.Requires("fulfil:order:view"))
//	pd.Topic("fulfil:field-worker:{principal}:jobs")
//	pushes, err := pd.Build(ctx, b, db, nil)
//	runner, err := usecase.NewRunner(b, outbox, db, pushes.RunnerOption())
//	tickets, err := pushes.TicketRoutes()                         // POST /api/push/ticket, among the server's tables
//
// A browser front end gets its ticket from that route (push contract 6.4a): the application writes
// no ticket endpoint. The route is the checked mint, [Pushes.TicketUnderRules], which mints only
// for topics the declared rules allow the caller, so declare a rule for every topic a front end
// follows. The plain mint ([Pushes.Ticket], [Pushes.TicketWith]) checks nothing: it is for an
// application that has done an access check the rules cannot express.
//
// The rest of the package is the host the gateway is built on. A host that serves many
// applications (the gateway) builds the module with [MultiApplication]; see the contract's
// amendment 16. One relay at a time moves the committed pushes, in order, into a log every
// instance follows (the A1 driver, [PostgresLog], keeps it in fw_push_log); each instance's hub fans
// them out to its streams by topic and client, replays what a reconnecting client missed and sends a
// reset to one that was away too long. The A1 log is a table partitioned by day, so with push.driver
// postgres (a host's default) the host registers it with the partition manager and gives the built
// partitions to Build ([LogTable], [LogPartitions]); the module does not start otherwise. The redis
// driver needs no partitions. The host creates the tables itself, from the files of [Migrations].
package push
