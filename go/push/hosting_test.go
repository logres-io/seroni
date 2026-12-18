package push

// The seam through which this package's tests build a single-application host. A service does not
// host push streams (push contract section 18): Build refuses postgres and redis for it, and the
// module contributes no migration set. The host's own tests (hub, log, relay, routes, tickets,
// replay) still run against a single application, which no exported option can build.

// hostedDeclare makes Declare contribute the host's migration set.
func hostedDeclare(o *declareOptions) { o.hostedMigrations = true }

// hostedBuild lets Build host streams for the one application it was built for.
func hostedBuild(o *options) { o.hostSingle = true }
