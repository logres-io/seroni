package sampleitem

import "seroni.logres.io/go/logres"

// DefineFor declares what the platform is told about sample items, in code: the event types the
// use cases write, so the platform accepts them and another service can subscribe. `sync` sends
// them at deploy time. The review timer needs no subscription: a job without one is signed by the
// application's service account.
func DefineFor(d *logres.Declared) {
	d.Definitions(ModuleID).
		EventTypeOf(OpenedType, "Sample item opened", "A sample item was opened.").
		EventTypeOf(ClosedType, "Sample item closed", "A sample item was closed.").
		EventTypeOf(FlaggedType, "Sample item flagged", "A sample item was still open when its review was due.")
}
