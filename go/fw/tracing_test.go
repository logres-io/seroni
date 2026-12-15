package fw_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/background"
	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/trace"
)

// The core's part of the tracing contract: the logging settings and the fields a log line takes
// from its context (section 9), the tracer and its exporter (sections 7 and 8).

// started starts an application with env (APP_ENV test unless env names one) and returns it with
// what it wrote to standard error.
func started(t *testing.T, env map[string]string, opts ...fw.Option) (*fw.Running, *syncBuffer) {
	t.Helper()
	if env == nil {
		env = map[string]string{}
	}
	if _, ok := env["APP_ENV"]; !ok {
		env["APP_ENV"] = "test"
	}
	stderr := &syncBuffer{}
	app := fw.New("demo", append([]fw.Option{
		fw.WithEnvironment(env), fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, stderr),
	}, opts...)...)
	r, err := app.Start(t.Context(), func(context.Context, *fw.Boot) (fw.Serve, error) { return nil, nil })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Shutdown() })
	return r, stderr
}

// startProblems returns the problems an application with env fails to start with.
func startProblems(t *testing.T, env map[string]string) []fw.Problem {
	t.Helper()
	app := fw.New("demo", fw.WithEnvironment(env), fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, &bytes.Buffer{}))
	r, err := app.Start(t.Context(), func(context.Context, *fw.Boot) (fw.Serve, error) { return nil, nil })
	if err == nil {
		_ = r.Shutdown()
		t.Fatalf("started with %v", env)
	}
	se, ok := errors.AsType[*fw.StartupError](err)
	if !ok {
		t.Fatalf("error %v is not a start-up error", err)
	}
	return se.Problems
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// line returns the one line written that contains text.
func (s *syncBuffer) line(t *testing.T, text string) string {
	t.Helper()
	var found []string
	for l := range strings.SplitSeq(s.String(), "\n") {
		if strings.Contains(l, text) {
			found = append(found, l)
		}
	}
	if len(found) != 1 {
		t.Fatalf("%d lines contain %q:\n%s", len(found), text, s.String())
	}
	return found[0]
}

// fakeExporter records the spans it is given.
type fakeExporter struct {
	mu    sync.Mutex
	spans []trace.SpanData
	shut  bool
}

func (f *fakeExporter) Export(_ context.Context, spans []trace.SpanData) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.spans = append(f.spans, spans...)
	return nil
}

func (f *fakeExporter) Shutdown(context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.shut = true
	return nil
}

func counter(b *fw.Boot, name string, labels ...string) float64 {
	for _, f := range b.Metrics().Snapshot().Families {
		if f.Name != name {
			continue
		}
		for _, s := range f.Samples {
			if strings.Join(s.LabelValues, ",") == strings.Join(labels, ",") {
				return s.Value
			}
		}
	}
	return 0
}

func TestTheLogLevelIsASetting(t *testing.T) {
	t.Parallel()
	r, out := started(t, nil)
	log := r.Boot().Logger("orders")
	log.Debug("not written by default")
	log.Info("written by default")
	if s := out.String(); strings.Contains(s, "not written") || !strings.Contains(out.line(t, "written by default"), `"module":"orders"`) {
		t.Errorf("at the default level:\n%s", s)
	}

	r, out = started(t, map[string]string{"APP_LOG_LEVEL": "debug"})
	r.Boot().Logger("orders").Debug("written at debug")
	if l := out.line(t, "written at debug"); !strings.Contains(l, `"level":"DEBUG"`) {
		t.Errorf("line %s", l)
	}

	r, out = started(t, map[string]string{"APP_LOG_LEVEL": "error"})
	r.Boot().Logger("orders").Warn("not written at error")
	if strings.Contains(out.String(), "not written at error") {
		t.Errorf("a warning at level error:\n%s", out.String())
	}
}

func TestTheTextFormatIsForLocalAndTestOnly(t *testing.T) {
	t.Parallel()
	r, out := started(t, map[string]string{"APP_LOG_FORMAT": "text"})
	r.Boot().Logger("orders").Info("for a terminal")
	if l := out.line(t, "for a terminal"); !strings.Contains(l, `msg="for a terminal"`) || !strings.Contains(l, "module=orders") {
		t.Errorf("line %s", l)
	}
	problems := startProblems(t, map[string]string{"APP_ENV": "production", "APP_LOG_FORMAT": "text"})
	if len(problems) != 1 || problems[0].Key != "app.log.format" ||
		problems[0].Message != "text is allowed only when APP_ENV is local or test, and it is production" {
		t.Errorf("problems %+v", problems)
	}
}

func TestALogLineTakesTheTraceAndTheContextsFieldsFromItsContext(t *testing.T) {
	t.Parallel()
	r, out := started(t, nil)
	b := r.Boot()
	cx := fw.ContextFor(fw.MustClientID("acme"))
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "GET /orders")
	ctx = fw.WithLogContext(ctx, cx)
	log := b.Logger("orders")

	log.InfoContext(ctx, "with the context")
	l := out.line(t, "with the context")
	for _, want := range []string{
		`"trace_id":"` + root.Context().TraceID.String() + `"`, `"span_id":"` + root.Context().SpanID.String() + `"`,
		`"client":"acme"`, `"correlation_id":"` + cx.Correlation().String() + `"`, `"module":"orders"`,
	} {
		if !strings.Contains(l, want) {
			t.Errorf("the line lacks %s:\n%s", want, l)
		}
	}

	log.LogAttrs(ctx, slog.LevelInfo, "with both", cx.LogAttrs()...)
	if l := out.line(t, "with both"); strings.Count(l, `"client"`) != 1 || strings.Count(l, `"correlation_id"`) != 1 || !strings.Contains(l, `"trace_id"`) {
		t.Errorf("a field is repeated or missing:\n%s", l)
	}

	log.Info("without the context")
	if l := out.line(t, "without the context"); strings.Contains(l, "trace_id") || strings.Contains(l, "client") {
		t.Errorf("a line logged without the context gained fields:\n%s", l)
	}
	root.End()
}

func TestALoggerGivenInCodeIsUsedAsItIsAndStillGainsTheFields(t *testing.T) {
	t.Parallel()
	given := &syncBuffer{}
	logger := slog.New(slog.NewTextHandler(given, &slog.HandlerOptions{Level: slog.LevelWarn}))
	r, _ := started(t, map[string]string{"APP_ENV": "production", "APP_LOG_LEVEL": "debug", "APP_LOG_FORMAT": "text"}, fw.WithLogger(logger))
	b := r.Boot()
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "GET /orders")
	b.Logger("orders").InfoContext(ctx, "below the given logger's level")
	b.Logger("orders").WarnContext(ctx, "at the given logger's level")
	if strings.Contains(given.String(), "below the given") {
		t.Errorf("app.log.level was applied to a logger given in code:\n%s", given.String())
	}
	if l := given.line(t, "at the given logger's level"); !strings.Contains(l, "trace_id="+root.Context().TraceID.String()) {
		t.Errorf("line %s", l)
	}
	root.End()
}

func TestWithoutAnExporterIdsAreMadeAndNothingIsRecorded(t *testing.T) {
	t.Parallel()
	r, _ := started(t, nil)
	b := r.Boot()
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "GET /orders")
	if c, ok := trace.FromContext(ctx); !ok || !c.IsValid() {
		t.Error("no ids without an exporter")
	}
	root.Fail(errors.New("boom"))
	root.End()
	for _, res := range r.Health(t.Context()).Results {
		if res.Name == "tracing" {
			t.Error("a tracing health check without an exporter")
		}
	}
	if counter(b, "fw_tracing_parts_total", "error") != 0 {
		t.Error("a part was counted without an exporter")
	}
}

func TestKeptSpansReachAnExporterGivenInCode(t *testing.T) {
	t.Parallel()
	e := &fakeExporter{}
	r, _ := started(t, map[string]string{"TRACING_SAMPLE_RATIO": "0"}, fw.WithTraceExporter(e))
	b := r.Boot()
	_, quiet := b.Tracer().Root(t.Context(), trace.Server, "GET /orders")
	quiet.End()
	ctx, failed := b.Tracer().Root(t.Context(), trace.Server, "POST /orders")
	_, inner := trace.Start(ctx, "usecase place-order")
	inner.Fail(errors.New("boom"))
	inner.End()
	failed.End()

	var health string
	for _, res := range r.Health(t.Context()).Results {
		if res.Name == "tracing" {
			health = res.Status.String()
		}
	}
	if health != fw.Up.String() {
		t.Errorf("tracing health %q", health)
	}
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.spans) != 2 || e.spans[0].Name != "usecase place-order" || e.spans[1].Name != "POST /orders" || !e.shut {
		t.Fatalf("exported %d spans, shut down %v: want the failed part's two, sent at shutdown", len(e.spans), e.shut)
	}
	for labels, want := range map[string]float64{"error": 1, "no": 1} {
		if got := counter(b, "fw_tracing_parts_total", labels); got != want {
			t.Errorf("fw_tracing_parts_total{kept=%q} is %v, want %v", labels, got, want)
		}
	}
	for labels, want := range map[string]float64{"exported": 2, "not_kept": 1} {
		if got := counter(b, "fw_tracing_spans_total", labels); got != want {
			t.Errorf("fw_tracing_spans_total{result=%q} is %v, want %v", labels, got, want)
		}
	}
}

func TestTheOTLPExporterIsConfigured(t *testing.T) {
	t.Parallel()
	var (
		mu     sync.Mutex
		bodies []string
		key    string
	)
	collector := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		mu.Lock()
		defer mu.Unlock()
		bodies = append(bodies, req.URL.Path+" "+string(body))
		key = req.Header.Get("X-Collector-Key")
	}))
	defer collector.Close()
	r, _ := started(t, map[string]string{
		"TRACING_EXPORTER": "otlp", "TRACING_OTLP_ENDPOINT": collector.URL, "TRACING_OTLP_HEADERS": "X-Collector-Key=k1, X-Other=o",
		"TRACING_SAMPLE_RATIO": "1",
	}, fw.WithVersion("1.4.2"))
	_, root := r.Boot().Tracer().Root(t.Context(), trace.Server, "GET /orders")
	root.End()
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(bodies) != 1 || key != "k1" {
		t.Fatalf("%d exports, key %q", len(bodies), key)
	}
	for _, want := range []string{
		"/v1/traces ", `{"key":"service.name","value":{"stringValue":"demo"}}`,
		`{"key":"deployment.environment.name","value":{"stringValue":"test"}}`, `{"key":"service.instance.id"`,
		`{"key":"service.version","value":{"stringValue":"1.4.2"}}`, `"name":"GET /orders","kind":2`,
	} {
		if !strings.Contains(bodies[0], want) {
			t.Errorf("the export lacks %s:\n%s", want, bodies[0])
		}
	}
}

func TestTheLogExporterWritesADebugLinePerSpan(t *testing.T) {
	t.Parallel()
	r, out := started(t, map[string]string{"TRACING_EXPORTER": "log", "TRACING_SAMPLE_RATIO": "1", "APP_LOG_LEVEL": "debug"})
	_, root := r.Boot().Tracer().Root(t.Context(), trace.Server, "GET /orders", trace.WithAttrs(trace.Int("http.response.status_code", 200)))
	root.End()
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	l := out.line(t, `"span":"GET /orders"`)
	for _, want := range []string{`"level":"DEBUG"`, `"module":"tracing"`, `"kind":"SERVER"`, `"http.response.status_code":200`, `"trace_id":"` + root.Context().TraceID.String()} {
		if !strings.Contains(l, want) {
			t.Errorf("the line lacks %s:\n%s", want, l)
		}
	}
}

func TestTheTracingSettingsAreChecked(t *testing.T) {
	t.Parallel()
	for name, c := range map[string]struct {
		env          map[string]string
		key, message string
	}{
		"the log exporter outside local and test": {
			map[string]string{"APP_ENV": "production", "TRACING_EXPORTER": "log"},
			"tracing.exporter", "log is allowed only when APP_ENV is local or test, and it is production",
		},
		"otlp without an endpoint": {
			map[string]string{"TRACING_EXPORTER": "otlp"},
			"tracing.otlp.endpoint", "is required by tracing.exporter otlp",
		},
		"an endpoint that is not http": {
			map[string]string{"TRACING_EXPORTER": "otlp", "TRACING_OTLP_ENDPOINT": "grpc://collector:4317"},
			"tracing.otlp.endpoint", "must be an absolute http or https URL",
		},
		"headers that are not pairs": {
			map[string]string{"TRACING_EXPORTER": "otlp", "TRACING_OTLP_ENDPOINT": "http://collector:4318", "TRACING_OTLP_HEADERS": "hunter2"},
			"tracing.otlp.headers", "must be Name=value pairs separated by commas",
		},
	} {
		problems := startProblems(t, c.env)
		if len(problems) != 1 || problems[0].Key != c.key || problems[0].Message != c.message {
			t.Errorf("%s: problems %+v", name, problems)
		}
	}
	for _, ratio := range []string{"2", "-0.1", "half", "NaN"} {
		problems := startProblems(t, map[string]string{"TRACING_SAMPLE_RATIO": ratio})
		if len(problems) != 1 || problems[0].Key != "tracing.sample-ratio" || !strings.Contains(problems[0].Message, "must be a number from 0 to 1, was "+ratio) {
			t.Errorf("ratio %s: problems %+v", ratio, problems)
		}
	}
}

func TestPlacingAContextSetsItsAttributesAndAppliesTheCaptureSwitch(t *testing.T) {
	t.Parallel()
	e := &fakeExporter{}
	r, out := started(t, map[string]string{"TRACING_SAMPLE_RATIO": "0"}, fw.WithTraceExporter(e))
	b := r.Boot()
	b.CaptureWhen(func(cx fw.Context) bool { return cx.Client() == fw.MustClientID("acme") })
	for _, client := range []string{"acme", "globex"} {
		cx := fw.ContextFor(fw.MustClientID(client)).WithPrincipal(fw.MustPrincipalID("usr_1")).WithApplication(fw.MustApplicationCode("orders"))
		ctx, root := b.Tracer().Root(t.Context(), trace.Server, "GET /orders "+client)
		ctx = b.PlaceContext(ctx, cx)
		b.Logger("orders").InfoContext(ctx, "placed for "+client)
		if got := root.Context().Sampled; got != (client == "acme") {
			t.Errorf("%s: the part says sampled %v", client, got)
		}
		root.End()
		if l := out.line(t, "placed for "+client); !strings.Contains(l, `"client":"`+client+`"`) || !strings.Contains(l, `"trace_id"`) {
			t.Errorf("line %s", l)
		}
	}
	if got := b.PlaceContext(t.Context(), fw.Context{}); got != t.Context() {
		t.Error("the zero Context was placed")
	}
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.spans) != 1 || e.spans[0].Name != "GET /orders acme" {
		t.Fatalf("exported %+v: want only the client capturing is on for", e.spans)
	}
	got := map[string]string{}
	for _, a := range e.spans[0].Attrs {
		got[a.Key] = a.Str()
	}
	for key, want := range map[string]string{"fw.client": "acme", "fw.principal": "usr_1", "fw.application": "orders"} {
		if got[key] != want {
			t.Errorf("attribute %s is %q, want %q", key, got[key], want)
		}
	}
	if got["fw.correlation_id"] == "" || counter(b, "fw_tracing_parts_total", "capture") != 1 {
		t.Errorf("correlation id %q, capture parts %v", got["fw.correlation_id"], counter(b, "fw_tracing_parts_total", "capture"))
	}
}

func TestALoopRunIsARootAndEachClientTurnIsASpanThatAppliesTheCaptureSwitch(t *testing.T) {
	t.Parallel()
	e := &fakeExporter{}
	stderr := &syncBuffer{}
	app := fw.New("demo", fw.WithEnvironment(map[string]string{"APP_ENV": "test", "TRACING_SAMPLE_RATIO": "0"}),
		fw.WithConfigDir(t.TempDir()), fw.WithOutput(&bytes.Buffer{}, stderr), fw.WithTraceExporter(e))
	ran := make(chan struct{})
	var once sync.Once
	r, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		b.CaptureWhen(func(cx fw.Context) bool { return cx.Client() == fw.MustClientID("acme") })
		log := b.Logger("sweep")
		b.Loop("sweep", background.Options{Interval: time.Hour}, func(ctx context.Context, tick background.Tick) error {
			if tick.Run > 1 {
				return nil
			}
			clients := []fw.ClientID{fw.MustClientID("globex"), fw.MustClientID("acme")}
			fw.EachClient(ctx, log, fw.ContextFor(fw.PlatformClient), clients, func(ctx context.Context, cx fw.Context) (int, error) {
				log.InfoContext(ctx, "swept "+cx.Client().String())
				if cx.Client() == fw.MustClientID("globex") {
					return 0, errors.New("globex's ledger at 10.1.2.3 is locked")
				}
				return 1, nil
			})
			once.Do(func() { close(ran) })
			return nil
		})
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	<-ran
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	var root trace.SpanData
	turns := map[string]trace.SpanData{}
	for _, s := range e.spans {
		switch s.Name {
		case "loop sweep":
			root = s
		case "client turn":
			for _, a := range s.Attrs {
				if a.Key == "fw.client" {
					turns[a.Str()] = s
				}
			}
		}
	}
	if root.Name == "" || !root.Parent.IsZero() || root.Kind != trace.Internal {
		t.Fatalf("the run capturing is on for was not kept as a root: %+v", e.spans)
	}
	if len(turns) != 2 || turns["acme"].Parent != root.SpanID || turns["acme"].Status != trace.Unset {
		t.Fatalf("turns %+v", turns)
	}
	if g := turns["globex"]; g.Status != trace.Error || g.Message != "work for client failed" || strings.Contains(g.Message, "10.1.2.3") {
		t.Errorf("the failed turn: status %v, message %q", g.Status, g.Message)
	}
	// each turn's log lines carry its client and its span without the task adding them
	if l := stderr.line(t, "swept acme"); !strings.Contains(l, `"client":"acme"`) || !strings.Contains(l, `"span_id":"`+turns["acme"].SpanID.String()+`"`) {
		t.Errorf("line %s", l)
	}
}

func TestAFieldTheLoggerWasDerivedWithIsNotRepeatedFromTheContext(t *testing.T) {
	t.Parallel()
	r, out := started(t, nil)
	b := r.Boot()
	cx := fw.ContextFor(fw.MustClientID("acme"))
	ctx := b.PlaceContext(t.Context(), cx)
	var with []any
	for _, a := range cx.LogAttrs() {
		with = append(with, a)
	}
	log := b.Logger("orders").With(with...)
	log.InfoContext(ctx, "derived and placed")
	l := out.line(t, "derived and placed")
	if n := strings.Count(l, `"client":"acme"`); n != 1 {
		t.Errorf("the client appears %d times in %s", n, l)
	}
}

func TestWarnAndErrorLogsAttachSafeEventsToActiveSpan(t *testing.T) {
	t.Parallel()
	e := &fakeExporter{}
	r, _ := started(t, map[string]string{"TRACING_SAMPLE_RATIO": "1"}, fw.WithTraceExporter(e))
	b := r.Boot()
	ctx, root := b.Tracer().Root(t.Context(), trace.Server, "POST /orders")
	log := b.Logger("orders")
	log.InfoContext(ctx, "ordinary info", slog.String("email", "ada@example.com"))
	log.WarnContext(ctx, "retrying upstream",
		slog.String("email", "ada@example.com"),
		slog.String(errlog.KeyCode, "UPSTREAM_BUSY"),
		slog.String(errlog.KeyType, "*net.OpError"),
		slog.String(errlog.KeyError, "dial tcp 10.0.0.5:443: hunter2"),
	)
	log.ErrorContext(ctx, "processing failed",
		slog.String(errlog.KeyCode, "INTERNAL"),
		slog.String("secret_hint", "never-on-span"),
	)
	root.End()
	if err := r.Shutdown(); err != nil {
		t.Fatal(err)
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.spans) != 1 {
		t.Fatalf("spans = %d, want 1", len(e.spans))
	}
	events := e.spans[0].Events
	if len(events) != 2 {
		t.Fatalf("events = %+v, want 2 (WARN and ERROR only)", events)
	}
	if events[0].Name != "log" || events[1].Name != "log" {
		t.Fatalf("event names = %q, %q", events[0].Name, events[1].Name)
	}
	attrMap := func(ev trace.Event) map[string]string {
		m := map[string]string{}
		for _, a := range ev.Attrs {
			m[a.Key] = a.Str()
		}
		return m
	}
	warnAttrs := attrMap(events[0])
	if warnAttrs["log.severity"] != "WARN" || warnAttrs["log.message"] != "retrying upstream" ||
		warnAttrs[errlog.KeyCode] != "UPSTREAM_BUSY" || warnAttrs[errlog.KeyType] != "*net.OpError" {
		t.Errorf("warn event attrs = %v", warnAttrs)
	}
	for k, v := range warnAttrs {
		if k == "email" || k == errlog.KeyError || strings.Contains(v, "ada@example.com") || strings.Contains(v, "hunter2") {
			t.Errorf("warn event leaked unsafe attr %s=%q", k, v)
		}
	}
	errAttrs := attrMap(events[1])
	if errAttrs["log.severity"] != "ERROR" || errAttrs["log.message"] != "processing failed" || errAttrs[errlog.KeyCode] != "INTERNAL" {
		t.Errorf("error event attrs = %v", errAttrs)
	}
	if _, leaked := errAttrs["secret_hint"]; leaked {
		t.Errorf("error event leaked arbitrary attr: %v", errAttrs)
	}
}

func TestTheOTLPExporterFallsBackToStandardEnvVars(t *testing.T) {
	t.Parallel()
	var (
		mu    sync.Mutex
		paths []string
	)
	collector := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, req *http.Request) {
		_, _ = io.ReadAll(req.Body)
		mu.Lock()
		paths = append(paths, req.URL.Path)
		mu.Unlock()
	}))
	defer collector.Close()

	// OTEL_EXPORTER_OTLP_ENDPOINT works when tracing.otlp.endpoint is unset.
	r1, _ := started(t, map[string]string{
		"TRACING_EXPORTER":            "otlp",
		"OTEL_EXPORTER_OTLP_ENDPOINT": collector.URL,
		"TRACING_SAMPLE_RATIO":        "1",
	})
	_, root1 := r1.Boot().Tracer().Root(t.Context(), trace.Server, "GET /fallback")
	root1.End()
	if err := r1.Shutdown(); err != nil {
		t.Fatal(err)
	}

	// OTEL_EXPORTER_OTLP_TRACES_ENDPOINT takes precedence over OTEL_EXPORTER_OTLP_ENDPOINT.
	r2, _ := started(t, map[string]string{
		"TRACING_EXPORTER":                   "otlp",
		"OTEL_EXPORTER_OTLP_ENDPOINT":        "http://127.0.0.1:1",
		"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": collector.URL + "/custom/traces",
		"TRACING_SAMPLE_RATIO":               "1",
	})
	_, root2 := r2.Boot().Tracer().Root(t.Context(), trace.Server, "GET /traces-specific")
	root2.End()
	if err := r2.Shutdown(); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(paths) != 2 || paths[0] != "/v1/traces" || paths[1] != "/custom/traces" {
		t.Fatalf("received export paths = %v, want [/v1/traces /custom/traces]", paths)
	}

	// Invalid fallback URL fails startup cleanly on tracing.otlp.endpoint.
	problems := startProblems(t, map[string]string{
		"APP_ENV":                     "test",
		"TRACING_EXPORTER":            "otlp",
		"OTEL_EXPORTER_OTLP_ENDPOINT": "not-a-url",
	})
	if len(problems) != 1 || problems[0].Key != "tracing.otlp.endpoint" {
		t.Fatalf("problems = %+v, want tracing.otlp.endpoint error", problems)
	}
}
