package fw

import (
	"context"
	"io"
	"log/slog"
	"slices"
	"sync/atomic"

	"seroni.logres.io/go/errlog"
	"seroni.logres.io/go/trace"
)

// LogLevel is the value of app.log.level.
type LogLevel string

// The log levels.
const (
	LogDebug LogLevel = "debug"
	LogInfo  LogLevel = "info"
	LogWarn  LogLevel = "warn"
	LogError LogLevel = "error"
)

// LogFormat is the value of app.log.format.
type LogFormat string

// The log formats. Text is for a terminal: it is refused unless APP_ENV is local or test.
const (
	LogJSON LogFormat = "json"
	LogText LogFormat = "text"
)

func (l LogLevel) level() slog.Level {
	switch l {
	case LogDebug:
		return slog.LevelDebug
	case LogWarn:
		return slog.LevelWarn
	case LogError:
		return slog.LevelError
	case LogInfo:
		return slog.LevelInfo
	default:
		return slog.LevelInfo
	}
}

// newLogger returns the framework's own logger: one line per record on w, with the fields the
// record's context carries (tracing contract section 9).
func newLogger(w io.Writer, level LogLevel, format LogFormat) *slog.Logger {
	o := &slog.HandlerOptions{Level: level.level()}
	if format == LogText {
		return slog.New(contextHandler{inner: slog.NewTextHandler(w, o)})
	}
	return slog.New(contextHandler{inner: slog.NewJSONHandler(w, o)})
}

// ContextFields returns l writing, on each line, the fields of the context the line is logged
// with: trace_id and span_id of the active span and the Context's fields the framework placed
// ([Boot.PlaceContext]). The application's own logger already does; this is for a logger built
// elsewhere (a test, a library). A logger that already does is returned as it is.
func ContextFields(l *slog.Logger) *slog.Logger {
	if _, ok := l.Handler().(contextHandler); ok {
		return l
	}
	return slog.New(contextHandler{inner: l.Handler()})
}

// contextHandler adds to each record the fields of the context it was logged with: trace_id and
// span_id of the active span, and the Context's fields the framework placed there. A field the call
// site already gave, or the logger was derived with (With), is not repeated. A record logged
// without the context gains nothing.
type contextHandler struct {
	inner slog.Handler
	// derived holds the keys of the fields the logger was derived with, outside any group.
	derived []string
	grouped bool
}

func (h contextHandler) Enabled(ctx context.Context, l slog.Level) bool {
	return h.inner.Enabled(ctx, l)
}

func (h contextHandler) Handle(ctx context.Context, r slog.Record) error {
	if r.Level >= slog.LevelWarn {
		recordSpanLogEvent(ctx, r)
	}
	attrs := trace.LogAttrs(ctx)
	if len(attrs) == 0 {
		return h.inner.Handle(ctx, r)
	}
	r = r.Clone()
	for _, a := range attrs {
		given := slices.Contains(h.derived, a.Key)
		r.Attrs(func(have slog.Attr) bool {
			if given {
				return false
			}
			given = have.Key == a.Key
			return !given
		})
		if !given {
			r.AddAttrs(a)
		}
	}
	return h.inner.Handle(ctx, r)
}

// recordSpanLogEvent attaches a WARN or ERROR log record to the active span as an event carrying
// only the severity, message, and safe errlog metadata keys (error_code, error_type, error_kind,
// error_origin) — never arbitrary log attributes or raw error text.
func recordSpanLogEvent(ctx context.Context, r slog.Record) {
	if _, ok := trace.FromContext(ctx); !ok {
		return
	}
	attrs := make([]trace.Attr, 0, 6)
	attrs = append(attrs, trace.String("log.severity", r.Level.String()), trace.String("log.message", r.Message))
	r.Attrs(func(a slog.Attr) bool {
		switch a.Key {
		case errlog.KeyCode, errlog.KeyType, errlog.KeyKind, errlog.KeyOrigin:
			if v := a.Value.String(); v != "" {
				attrs = append(attrs, trace.String(a.Key, v))
			}
		}
		return true
	})
	trace.SpanFromContext(ctx).Event("log", attrs...)
}

func (h contextHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	next := contextHandler{inner: h.inner.WithAttrs(attrs), derived: h.derived, grouped: h.grouped}
	if !h.grouped {
		next.derived = slices.Clone(h.derived)
		for _, a := range attrs {
			next.derived = append(next.derived, a.Key)
		}
	}
	return next
}

func (h contextHandler) WithGroup(name string) slog.Handler {
	return contextHandler{inner: h.inner.WithGroup(name), derived: h.derived, grouped: true}
}

// PlaceContext is what the framework does where it makes a Context for a piece of work (a route's
// context resolution, a receiver, a loop run, each turn of EachClient): it returns ctx carrying
// cx's log fields ([WithLogContext]), sets the client, the correlation id, the principal's id and
// the application on the active span, and keeps the span's part when capturing is switched on for
// cx's client ([Boot.CaptureWhen]). The Context stays an explicit value.
func (b *Boot) PlaceContext(ctx context.Context, cx Context) context.Context {
	if cx.IsZero() {
		return ctx
	}
	span := trace.SpanFromContext(ctx)
	attrs := []trace.Attr{trace.String("fw.client", cx.client.v), trace.String("fw.correlation_id", cx.correlation.v)}
	if !cx.principal.IsZero() {
		attrs = append(attrs, trace.String("fw.principal", cx.principal.v))
	}
	if !cx.application.IsZero() {
		attrs = append(attrs, trace.String("fw.application", cx.application.v))
	}
	span.SetAttr(attrs...)
	if on := b.capture.Load(); on != nil && (*on)(cx) {
		span.Keep(trace.KeptCapture)
	}
	return b.withCapture(WithLogContext(ctx, cx))
}

type captureKey struct{}

// withCapture lets [EachClient] find the capture switch: a turn has a Context of its own and no
// Boot. It is the one thing besides log fields that is read back from ctx.
func (b *Boot) withCapture(ctx context.Context) context.Context {
	if ctx.Value(captureKey{}) == &b.capture {
		return ctx
	}
	return context.WithValue(ctx, captureKey{}, &b.capture)
}

// placeTurn is PlaceContext for one turn of [EachClient]: the turn is a span of its own, so that
// each client's work can be told apart inside a loop run or a request.
func placeTurn(ctx context.Context, cx Context) (context.Context, *trace.Span) {
	ctx, span := trace.Start(ctx, "client turn", trace.String("fw.client", cx.client.v), trace.String("fw.correlation_id", cx.correlation.v))
	if sw, ok := ctx.Value(captureKey{}).(*atomic.Pointer[func(Context) bool]); ok {
		if on := sw.Load(); on != nil && (*on)(cx) {
			span.Keep(trace.KeptCapture)
		}
	}
	return WithLogContext(ctx, cx), span
}

// CaptureWhen sets the switch that keeps every trace of a client an operator is looking at
// (tracing contract section 7): on is asked, with the Context of each piece of work, whether
// capturing is on. The flags module sets it; an application without one has no such switch. on
// must answer from memory, without blocking.
func (b *Boot) CaptureWhen(on func(cx Context) bool) { b.capture.Store(&on) }

// WithLogContext returns ctx carrying cx's fields for the log lines written with it: the framework
// calls it where it makes a Context (a route's context resolution, a receiver, a loop run, each
// turn of EachClient), so a call site does not add cx.LogAttrs() by hand. The Context itself stays
// an explicit value: nothing of it is ever read back from ctx but log fields.
func WithLogContext(ctx context.Context, cx Context) context.Context {
	return trace.ContextWithLogAttrs(ctx, cx.LogAttrs()...)
}

// ForClient re-scopes cx to client and refreshes ctx's log fields (and span capture, when active)
// together, so ctx and cx cannot drift apart when re-scoping outside [EachClient].
func ForClient(ctx context.Context, cx Context, client ClientID) (context.Context, Context) {
	scoped := cx.ForClient(client)
	if sw, ok := ctx.Value(captureKey{}).(*atomic.Pointer[func(Context) bool]); ok {
		if on := sw.Load(); on != nil && (*on)(scoped) {
			trace.SpanFromContext(ctx).Keep(trace.KeptCapture)
		}
	}
	return WithLogContext(ctx, scoped), scoped
}
