package flags

import "seroni.logres.io/go/fw"

// TracingCapture is the switch an operator turns on to keep every trace of one client, or of all
// (tracing contract section 7): off by default, operators only, never exposed to a client. Every
// application with the flags module has it; [Declare] adds it and [Build] gives it to the
// application's tracer, so no application code reads it. It has no expiry: switch it off when
// done. fw_tracing_capture_clients says for how many clients it is on.
var TracingCapture = Bool("tracing-capture", false).
	Description("Keep every trace of the client it is on for. Switch it off again when done.").
	Lifecycle(LifecyclePermanent)

// capturing counts what the active snapshot switches capturing on for: the clients with an
// override that is on, and whether it is on for every client. A killed flag is off for all.
func (f *Flags) capturing() (clients int, all bool) {
	flag := f.snap.Load().byKey[TracingCapture.Key()]
	if flag == nil || flag.state.Killed {
		return 0, false
	}
	for _, ov := range flag.state.ClientOverrides {
		if on, ok := ov.Value.(bool); ok && on {
			clients++
		}
	}
	on, ok := flag.state.DefaultValue.(bool)
	return clients, ok && on
}

// captureFor wires the switch into the application: the tracer asks it for each piece of work,
// from memory, and two gauges say what it is on for.
func (f *Flags) captureFor(b *fw.Boot) error {
	if _, declared := f.byKey[TracingCapture.Key()]; !declared {
		return nil // built from definitions that did not come from Declare
	}
	b.CaptureWhen(func(cx fw.Context) bool { return f.Enabled(cx, TracingCapture) })
	reg := b.Metrics()
	if err := reg.GaugeFunc("fw_tracing_capture_clients", "Clients the tracing-capture flag is switched on for by a client override.",
		func() float64 { n, _ := f.capturing(); return float64(n) }); err != nil {
		return err
	}
	return reg.GaugeFunc("fw_tracing_capture_all", "1 when the tracing-capture flag is on for every client, else 0.",
		func() float64 {
			if _, all := f.capturing(); all {
				return 1
			}
			return 0
		})
}
