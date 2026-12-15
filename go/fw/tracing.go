package fw

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"seroni.logres.io/go/config"
	"seroni.logres.io/go/trace"
)

// TraceExporter is the value of tracing.exporter.
type TraceExporter string

// The trace exporters (tracing contract section 8). With none, ids are made, propagated and logged
// and no span is recorded. The log exporter is refused unless APP_ENV is local or test.
const (
	TraceNone TraceExporter = "none"
	TraceOTLP TraceExporter = "otlp"
	TraceLog  TraceExporter = "log"
)

type tracingSettings struct {
	exporter   config.Handle[TraceExporter]
	endpoint   config.Handle[url.URL]
	headers    config.Handle[config.Secret]
	ratio      config.Handle[string]
	slow       config.Handle[time.Duration]
	queueSize  config.Handle[int]
	maxSpans   config.Handle[int]
	maxPartAge config.Handle[time.Duration]
	database   config.Handle[bool]
}

func declareTracing(d *Declarer) tracingSettings {
	d.ClaimComponent("tracing")
	return tracingSettings{
		exporter: config.Declare(d, config.Enum("tracing.exporter",
			"Where kept spans go: none (nothing is recorded), otlp, or log (local and test only).",
			TraceNone, TraceOTLP, TraceLog).WithDefault(TraceNone)),
		endpoint: config.Declare(d, config.URL("tracing.otlp.endpoint",
			"The collector's http or https URL; /v1/traces is used when it has no path. Required by the otlp exporter unless OTEL_EXPORTER_OTLP_TRACES_ENDPOINT or OTEL_EXPORTER_OTLP_ENDPOINT is set.")),
		headers: config.Declare(d, config.SecretValue("tracing.otlp.headers",
			"Headers sent with every export, as Name=value pairs separated by commas.")),
		ratio: config.Declare(d, config.String("tracing.sample-ratio",
			"Share of traces kept whatever happens in them, a number from 0 to 1.").
			WithDefault("0.1").Checked(func(s string) string {
			if _, ok := parseRatio(s); !ok {
				return "must be a number from 0 to 1, was " + s
			}
			return ""
		})),
		slow: config.Declare(d, config.Duration("tracing.slow-threshold",
			"A request, delivery or run that lasted at least this long is kept; 0 turns the rule off.").
			WithDefault(2*time.Second).Checked(config.Between(0, 24*time.Hour))),
		queueSize: config.Declare(d, config.Int("tracing.queue-size",
			"Most kept spans that wait to be exported; more are dropped and counted.").
			WithDefault(trace.DefaultQueueSize).Checked(config.Between(1, 1_000_000))),
		maxSpans: config.Declare(d, config.Int("tracing.max-spans",
			"Most spans recorded for one request, delivery or run; later ones are dropped and counted.").
			WithDefault(trace.DefaultMaxSpans).Checked(config.Between(1, 100_000))),
		maxPartAge: config.Declare(d, config.Duration("tracing.max-part-age",
			"How long the spans of one run are held before they are decided on what they hold.").
			WithDefault(trace.DefaultMaxPartAge).Checked(config.Between(time.Second, 24*time.Hour))),
		database: config.Declare(d, config.Bool("tracing.database",
			"Whether each database statement is a span. Statements are timed as metrics either way.").WithDefault(true)),
	}
}

func parseRatio(s string) (float64, bool) {
	f, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
	if err != nil || !(f >= 0 && f <= 1) {
		return 0, false
	}
	return f, true
}

// parseHeaders reads Name=value pairs separated by commas. The error never repeats a value.
func parseHeaders(s string) (map[string]string, error) {
	out := map[string]string{}
	for pair := range strings.SplitSeq(s, ",") {
		if strings.TrimSpace(pair) == "" {
			continue
		}
		name, value, ok := strings.Cut(pair, "=")
		name = strings.TrimSpace(name)
		if !ok || name == "" || strings.ContainsAny(name, " \t:") {
			return nil, errors.New("must be Name=value pairs separated by commas")
		}
		out[name] = strings.TrimSpace(value)
	}
	return out, nil
}

func localOrTest(env string) bool { return env == "local" || env == "test" }

// resolveOTLPEndpoint returns tracing.otlp.endpoint when set, else falls back to standard
// OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_ENDPOINT environment variables.
func (a *App) resolveOTLPEndpoint(b *Boot) (string, bool) {
	if endpoint, ok := a.core.tracing.endpoint.Lookup(b); ok {
		return endpoint.String(), true
	}
	for _, envKey := range []string{"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT"} {
		if raw, ok := b.LookupEnv(envKey); ok {
			if trimmed := strings.TrimSpace(raw); trimmed != "" {
				return trimmed, true
			}
		}
	}
	return "", false
}

// observabilityProblems checks the logging and tracing settings that depend on each other or on
// the environment, so that they are reported with every other configuration problem.
func (a *App) observabilityProblems(b *Boot) []Problem {
	var out []Problem
	env := b.Environment()
	if a.opts.ownLogger && a.core.logFormat.Get(b) == LogText && !localOrTest(env) {
		out = append(out, Problem{
			Module: coreModule, Key: "app.log.format",
			Message: fmt.Sprintf("text is allowed only when APP_ENV is local or test, and it is %s", env),
		})
	}
	if a.opts.traceExporter != nil {
		return out
	}
	t := a.core.tracing
	switch t.exporter.Get(b) {
	case TraceLog:
		if !localOrTest(env) {
			out = append(out, Problem{
				Module: coreModule, Key: "tracing.exporter",
				Message: fmt.Sprintf("log is allowed only when APP_ENV is local or test, and it is %s", env),
			})
		}
	case TraceOTLP:
		endpoint, ok := a.resolveOTLPEndpoint(b)
		if !ok {
			out = append(out, Problem{Module: coreModule, Key: "tracing.otlp.endpoint", Message: "is required by tracing.exporter otlp"})
			break
		}
		if _, err := trace.NewOTLP(trace.OTLPOptions{Endpoint: endpoint}); err != nil {
			out = append(out, Problem{Module: coreModule, Key: "tracing.otlp.endpoint", Message: strings.TrimPrefix(err.Error(), "trace: the OTLP endpoint ")})
		}
		if h, ok := t.headers.Lookup(b); ok {
			if _, err := parseHeaders(h.Reveal()); err != nil {
				out = append(out, Problem{Module: coreModule, Key: "tracing.otlp.headers", Message: err.Error()})
			}
		}
	case TraceNone:
	}
	return out
}

// configureLogging applies app.log.level and app.log.format to the framework's own logger. A logger
// given in code ([WithLogger]) is used as it is.
func (a *App) configureLogging(b *Boot) {
	if a.opts.ownLogger {
		a.opts.logger = newLogger(a.opts.stderr, a.core.logLevel.Get(b), a.core.logFormat.Get(b))
	}
}

// exporter returns the exporter the application's spans go to, nil for none.
func (a *App) exporter(b *Boot) (trace.Exporter, error) {
	if a.opts.traceExporter != nil {
		return a.opts.traceExporter, nil
	}
	t := a.core.tracing
	switch t.exporter.Get(b) {
	case TraceLog:
		return logExporter{log: b.Logger("tracing")}, nil
	case TraceOTLP:
		o := trace.OTLPOptions{Resource: []trace.Attr{
			trace.String("service.name", a.name),
			trace.String("deployment.environment.name", b.Environment()),
			trace.String("service.instance.id", b.ids.Generate()),
		}}
		if a.opts.version != "" {
			o.Resource = append(o.Resource, trace.String("service.version", a.opts.version))
		}
		if endpoint, ok := a.resolveOTLPEndpoint(b); ok {
			o.Endpoint = endpoint
		}
		if h, ok := t.headers.Lookup(b); ok {
			headers, err := parseHeaders(h.Reveal())
			if err != nil {
				return nil, err
			}
			o.Headers = headers
		}
		return trace.NewOTLP(o)
	case TraceNone:
		return nil, nil
	default:
		return nil, nil
	}
}

// buildTracing builds the application's tracer and, with an exporter, the queue in front of it,
// its metrics, its health check and its place in the lifecycle: it sends while the application
// runs and sends what is left as the last shutdown action, after the server drained.
func (a *App) buildTracing(b *Boot) error {
	t := a.core.tracing
	ratio, _ := parseRatio(t.ratio.Get(b))
	o := trace.Options{
		Now: a.opts.clock.Now, Ratio: ratio, SlowThreshold: t.slow.Get(b),
		MaxSpans: t.maxSpans.Get(b), MaxPartAge: t.maxPartAge.Get(b), Logger: b.Logger("tracing"),
	}
	exporter, err := a.exporter(b)
	if err != nil {
		return err
	}
	if exporter != nil {
		spans, err := b.metrics.Counter("fw_tracing_spans_total", "Spans by what became of them.", "result")
		if err != nil {
			return err
		}
		parts, err := b.metrics.Counter("fw_tracing_parts_total", "Requests, deliveries and runs by why their spans were kept.", "kept")
		if err != nil {
			return err
		}
		took, err := b.metrics.Timer("fw_tracing_export_duration_seconds", "Time one export of spans took.")
		if err != nil {
			return err
		}
		q, err := trace.NewQueue(trace.QueueOptions{
			Exporter: exporter, Now: a.opts.clock.Now, Size: t.queueSize.Get(b), Logger: o.Logger,
			Counted: func(result string, n int) { spans.With(result).Add(float64(n)) },
			Timed:   took.Record,
		})
		if err != nil {
			return err
		}
		o.Sink = q.Keep
		o.Decided = func(d trace.Decision) {
			parts.With(d.Reason.String()).Inc()
			if d.Reason == trace.KeptNo {
				spans.With("not_kept").Add(float64(d.Spans))
			}
			if d.Dropped > 0 {
				spans.With("dropped_part_limit").Add(float64(d.Dropped))
			}
		}
		b.Health("tracing", Informational, func(context.Context) error {
			if q.Failing() {
				return errors.New("the last three exports of spans failed")
			}
			return nil
		})
		var run queueRun
		b.OnStarted("tracing", func(ctx context.Context) error {
			run.start(ctx, q)
			return nil
		})
		b.OnShutdown("tracing", func(ctx context.Context) error {
			run.stop()
			return q.Close(ctx)
		})
	}
	tracer, err := trace.New(o)
	if err != nil {
		return err
	}
	b.tracer = tracer
	b.loops.Trace(tracer)
	return nil
}

// queueRun is the goroutine that sends the queue's batches while the application runs.
type queueRun struct {
	mu     sync.Mutex
	cancel context.CancelFunc
	done   chan struct{}
}

func (r *queueRun) start(ctx context.Context, q *trace.Queue) {
	run, cancel := context.WithCancel(context.WithoutCancel(ctx))
	done := make(chan struct{})
	r.mu.Lock()
	r.cancel, r.done = cancel, done
	r.mu.Unlock()
	go func() {
		defer close(done)
		q.Run(run)
	}()
}

// stop ends the goroutine and waits for it; it does nothing when the application never started.
func (r *queueRun) stop() {
	r.mu.Lock()
	cancel, done := r.cancel, r.done
	r.mu.Unlock()
	if cancel == nil {
		return
	}
	cancel()
	<-done
}

// logExporter writes each span as one DEBUG line (tracing.exporter log; local and test only).
type logExporter struct{ log *slog.Logger }

func (e logExporter) Export(ctx context.Context, spans []trace.SpanData) error {
	for i := range spans {
		s := &spans[i]
		attrs := []slog.Attr{
			slog.String("span", s.Name), slog.String("kind", s.Kind.String()),
			slog.String("trace_id", s.TraceID.String()), slog.String("span_id", s.SpanID.String()),
			slog.Duration("took", s.End.Sub(s.Start)),
		}
		if !s.Parent.IsZero() {
			attrs = append(attrs, slog.String("parent_span_id", s.Parent.String()))
		}
		if s.Status == trace.Error {
			attrs = append(attrs, slog.String("error", s.Message))
		}
		for _, a := range s.Attrs {
			switch a.Type() {
			case trace.TypeString:
				attrs = append(attrs, slog.String(a.Key, a.Str()))
			case trace.TypeInt:
				attrs = append(attrs, slog.Int64(a.Key, a.Int64()))
			case trace.TypeBool:
				attrs = append(attrs, slog.Bool(a.Key, a.IsTrue()))
			case trace.TypeFloat:
				attrs = append(attrs, slog.Float64(a.Key, a.Float64()))
			}
		}
		e.log.LogAttrs(ctx, slog.LevelDebug, "span", attrs...)
	}
	return nil
}

func (logExporter) Shutdown(context.Context) error { return nil }
