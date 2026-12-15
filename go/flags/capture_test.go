package flags_test

import (
	"bytes"
	"context"
	"sync"
	"testing"

	"seroni.logres.io/go/flags"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/trace"
)

// The tracing-capture flag keeps every trace of the client it is on for (tracing contract
// section 7).

type captureSink struct {
	mu    sync.Mutex
	spans []trace.SpanData
}

func (s *captureSink) Export(_ context.Context, spans []trace.SpanData) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.spans = append(s.spans, spans...)
	return nil
}

func (*captureSink) Shutdown(context.Context) error { return nil }

func gauge(b *fw.Boot, name string) float64 {
	for _, f := range b.Metrics().Snapshot().Families {
		if f.Name == name && len(f.Samples) == 1 {
			return f.Samples[0].Value
		}
	}
	return -1
}

func TestTheCaptureFlagKeepsEveryTraceOfTheClientItIsOnFor(t *testing.T) {
	t.Parallel()
	sink := &captureSink{}
	app := fw.New("capture-demo", fw.WithEnvironment(map[string]string{"APP_ENV": "test", "TRACING_SAMPLE_RATIO": "0"}),
		fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}), fw.WithTraceExporter(sink))
	d := flags.Declare(app, flagLocating.Definition())
	fake := flags.NewFake(fw.SystemClock())
	var built *flags.Flags
	r, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		f, err := flags.Build(ctx, b, d, flags.WithDriver(flags.Memory(fake)))
		built = f
		return nil, err
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Shutdown() })
	if built == nil {
		t.Fatal("build did not run")
		return
	}
	b := r.Boot()
	work := func(client string) {
		ctx, root := b.Tracer().Root(t.Context(), trace.Server, "GET /orders "+client)
		b.PlaceContext(ctx, fw.ContextFor(fw.MustClientID(client)))
		root.End()
	}
	work("acme") // off: nothing is kept at a share of zero
	if n := gauge(b, "fw_tracing_capture_clients"); n != 0 {
		t.Errorf("fw_tracing_capture_clients is %v before the switch", n)
	}

	fake.SetBoolForClient(flags.TracingCapture, fw.MustClientID("acme"), true)
	if err := built.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	work("acme")
	work("globex")
	if n, all := gauge(b, "fw_tracing_capture_clients"), gauge(b, "fw_tracing_capture_all"); n != 1 || all != 0 {
		t.Errorf("gauges: %v clients, all %v", n, all)
	}

	fake.SetBool(flags.TracingCapture, true) // for every client
	if err := built.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	work("initech")
	if all := gauge(b, "fw_tracing_capture_all"); all != 1 {
		t.Errorf("fw_tracing_capture_all is %v with the flag on for all", all)
	}
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	sink.mu.Lock()
	defer sink.mu.Unlock()
	var kept []string
	for _, s := range sink.spans {
		kept = append(kept, s.Name)
	}
	if len(kept) != 2 || kept[0] != "GET /orders acme" || kept[1] != "GET /orders initech" {
		t.Errorf("kept %v: want acme once the switch was on, and initech once it was on for all", kept)
	}
}

func TestTheCaptureFlagIsTheFrameworksOwn(t *testing.T) {
	t.Parallel()
	def := flags.TracingCapture.Definition()
	if def.DefaultBool || def.Governance != flags.GovernanceOperatorsOnly || def.ExposeToClient {
		t.Errorf("definition %+v: want off, operators only, not exposed to a client", def)
	}
	app := fw.New("capture-dup", fw.WithEnvironment(map[string]string{"APP_ENV": "test"}),
		fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	d := flags.Declare(app, flags.Bool("tracing-capture", true).Definition())
	if _, err := app.Start(t.Context(), func(ctx context.Context, b *fw.Boot) (fw.Serve, error) {
		_, err := flags.Build(ctx, b, d, flags.WithDriver(flags.Memory(nil)))
		return nil, err
	}); err == nil {
		t.Fatal("an application declared tracing-capture itself and started")
	}
	found := false
	for _, def := range flags.Declare(fw.New("capture-list"), flagLocating.Definition()).Definitions() {
		found = found || def.Key == "tracing-capture"
	}
	if !found {
		t.Error("Declare did not add tracing-capture")
	}
}
