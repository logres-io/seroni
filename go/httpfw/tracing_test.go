package httpfw_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"seroni.logres.io/go/fw"
	"seroni.logres.io/go/httpfw"
	"seroni.logres.io/go/trace"
)

// A request is a SERVER span (tracing contract sections 3, 6 and 7).

const (
	callerTrace = "4bf92f3577b34da6a3ce929d0e0e4736"
	callerSpan  = "00f067aa0ba902b7"
)

// traced is a dispatcher with a tracer whose decisions and kept spans the test reads.
type traced struct {
	*httpfw.Dispatcher
	log *logSink

	mu        sync.Mutex
	kept      []trace.SpanData
	decisions []trace.Decision
}

func (tr *traced) spans() []trace.SpanData {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return append([]trace.SpanData(nil), tr.kept...)
}

func (tr *traced) reasons() []trace.KeepReason {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	out := make([]trace.KeepReason, 0, len(tr.decisions))
	for _, d := range tr.decisions {
		out = append(out, d.Reason)
	}
	return out
}

func newTraced(t *testing.T, ratio float64, resolver httpfw.ContextResolver, tables ...*httpfw.Routes) *traced {
	t.Helper()
	tr := &traced{log: &logSink{}}
	tracer, err := trace.New(trace.Options{
		Now: time.Now, Ratio: ratio, IDs: trace.NewSeededIDs([32]byte{4}), //nolint:forbidigo // a test's clock
		Sink:    func(s []trace.SpanData) { tr.mu.Lock(); defer tr.mu.Unlock(); tr.kept = append(tr.kept, s...) },
		Decided: func(d trace.Decision) { tr.mu.Lock(); defer tr.mu.Unlock(); tr.decisions = append(tr.decisions, d) },
	})
	if err != nil {
		t.Fatal(err)
	}
	opts := []httpfw.Option{
		httpfw.WithLogger(fw.ContextFields(tr.log.logger())),
		httpfw.WithTracing(tracer, fw.WithLogContext, fw.MustPermission("demo:admin:tracing:capture")),
	}
	if resolver != nil {
		opts = append(opts, httpfw.WithResolver(resolver))
	}
	tr.Dispatcher = compile(t, opts, tables...)
	return tr
}

func attrOf(s trace.SpanData, key string) trace.Attr {
	for _, a := range s.Attrs {
		if a.Key == key {
			return a
		}
	}
	return trace.Attr{}
}

func orderRoutes() *httpfw.Routes {
	rt := httpfw.NewRoutes("orders")
	rt.Handle("GET /orders/{id}", func(w http.ResponseWriter, _ *http.Request) error { return jsonBody(w, `{}`) })
	rt.Handle("GET /broken", func(http.ResponseWriter, *http.Request) error {
		return errors.New("the database said no: secret detail")
	})
	rt.Handle("GET /panics", func(http.ResponseWriter, *http.Request) error { panic("boom") })
	rt.Handle("GET /refused", func(http.ResponseWriter, *http.Request) error {
		return httpfw.NewError(http.StatusConflict, "CONFLICT", "already shipped")
	})
	return rt
}

func TestARequestIsAServerSpanNamedForItsRoute(t *testing.T) {
	t.Parallel()
	tr := newTraced(t, 1, nil, orderRoutes())
	res := do(tr, "GET", "/orders/ord_7?expand=lines", "")
	spans := tr.spans()
	if len(spans) != 1 {
		t.Fatalf("%d spans", len(spans))
	}
	s := spans[0]
	if s.Name != "GET /orders/{id}" || s.Kind != trace.Server || s.Status != trace.Unset || !s.Parent.IsZero() {
		t.Errorf("span %+v", s)
	}
	if attrOf(s, "http.request.method").Str() != "GET" || attrOf(s, "http.route").Str() != "/orders/{id}" ||
		attrOf(s, "http.response.status_code").Int64() != 200 {
		t.Errorf("attributes %+v", s.Attrs)
	}
	for _, a := range s.Attrs {
		if strings.Contains(a.Str(), "ord_7") || strings.Contains(a.Str(), "expand") {
			t.Errorf("attribute %s carries the path's id or the query: %q", a.Key, a.Str())
		}
	}
	want := "00-" + s.TraceID.String() + "-" + s.SpanID.String() + "-01"
	if got := res.header.Get("traceparent"); got != want {
		t.Errorf("the response's traceparent is %q, want the span's %q", got, want)
	}
	if line := tr.log.String(); !strings.Contains(line, "msg=request") || !strings.Contains(line, "trace_id="+s.TraceID.String()) {
		t.Errorf("the access log line lacks the trace id:\n%s", line)
	}
}

func TestACallersTraceIsContinuedAndItsSampledFlagIsNotTrusted(t *testing.T) {
	t.Parallel()
	header := "00-" + callerTrace + "-" + callerSpan + "-01"

	kept := newTraced(t, 1, nil, orderRoutes())
	res := do(kept, "GET", "/orders/1", "", "traceparent", header, "tracestate", "vendor=a")
	spans := kept.spans()
	if len(spans) != 1 || spans[0].TraceID.String() != callerTrace || spans[0].Parent.String() != callerSpan || spans[0].State != "vendor=a" {
		t.Fatalf("spans %+v: want the caller's trace, its span as the parent, its state", spans)
	}
	if got := res.header.Get("traceparent"); !strings.HasPrefix(got, "00-"+callerTrace+"-") || strings.Contains(got, callerSpan) {
		t.Errorf("the response's traceparent %q is not this server's span in the caller's trace", got)
	}

	quiet := newTraced(t, 0, nil, orderRoutes())
	res = do(quiet, "GET", "/orders/1", "", "traceparent", header)
	if r := quiet.reasons(); len(r) != 1 || r[0] != trace.KeptNo {
		t.Errorf("an unverified caller's sampled flag kept the trace: %v", r)
	}
	if got := res.header.Get("traceparent"); !strings.HasSuffix(got, "-00") {
		t.Errorf("traceparent %q says sampled", got)
	}

	invalid := newTraced(t, 1, nil, orderRoutes())
	do(invalid, "GET", "/orders/1", "", "traceparent", "00-"+strings.ToUpper(callerTrace)+"-"+callerSpan+"-01")
	if s := invalid.spans(); len(s) != 1 || s[0].TraceID.String() == callerTrace || !s[0].Parent.IsZero() {
		t.Errorf("an invalid traceparent was not treated as absent: %+v", s)
	}
}

func TestADeliveryLongAfterItsRowWasWrittenStartsANewTraceThatLinksBack(t *testing.T) {
	t.Parallel()
	header := "00-" + callerTrace + "-" + callerSpan + "-00"
	state := func(age time.Duration) string {
		return "fw=t" + strconv.FormatInt(time.Now().Add(-age).Unix(), 10) + ",vendor=a" //nolint:forbidigo // a test's clock
	}
	soon := newTraced(t, 1, nil, orderRoutes())
	do(soon, "GET", "/orders/1", "", "traceparent", header, "tracestate", state(10*time.Minute))
	if s := soon.spans(); len(s) != 1 || s[0].TraceID.String() != callerTrace || s[0].Parent.String() != callerSpan || len(s[0].Links) != 0 {
		t.Errorf("ten minutes after: %+v, want a child of the producer's span", s)
	}
	late := newTraced(t, 1, nil, orderRoutes())
	do(late, "GET", "/orders/1", "", "traceparent", header, "tracestate", state(3*time.Hour))
	s := late.spans()
	if len(s) != 1 || s[0].TraceID.String() == callerTrace || !s[0].Parent.IsZero() || len(s[0].Links) != 1 ||
		s[0].Links[0].TraceID.String() != callerTrace || s[0].Links[0].SpanID.String() != callerSpan {
		t.Errorf("three hours after: %+v, want a new trace whose root links to the producer's span", s)
	}
}

func TestOnlyAServerErrorIsAnErrorAndItIsAlwaysKept(t *testing.T) {
	t.Parallel()
	for target, c := range map[string]struct {
		name   string
		status int64
		reason trace.KeepReason
	}{
		"/orders/1": {"GET /orders/{id}", 200, trace.KeptNo},
		"/refused":  {"GET /refused", 409, trace.KeptNo},
		"/nowhere":  {"GET <unmatched>", 404, trace.KeptNo},
		"/broken":   {"GET /broken", 500, trace.KeptError},
		"/panics":   {"GET /panics", 500, trace.KeptError},
	} {
		tr := newTraced(t, 0, nil, orderRoutes())
		res := do(tr, "GET", target, "")
		if r := tr.reasons(); len(r) != 1 || r[0] != c.reason {
			t.Errorf("%s: decided %v, want %v", target, r, c.reason)
		}
		if res.header.Get("traceparent") == "" {
			t.Errorf("%s: no traceparent on the response", target)
		}
		spans := tr.spans()
		if c.reason == trace.KeptNo {
			continue
		}
		if len(spans) != 1 || spans[0].Name != c.name || spans[0].Status != trace.Error || spans[0].Message != "answered 500" ||
			attrOf(spans[0], "http.response.status_code").Int64() != c.status {
			t.Errorf("%s: span %+v", target, spans)
		}
		if strings.Contains(spans[0].Message, "secret") {
			t.Errorf("%s: the span carries the error's text", target)
		}
	}
}

var quietLog = slog.New(slog.DiscardHandler)

func contextRoutes(seen *string, log *slog.Logger) *httpfw.Routes {
	rt := httpfw.NewRoutes("orders")
	rt.HandleContext("GET /orders", func(w http.ResponseWriter, r *http.Request, _ fw.Context) error {
		c, _ := trace.FromContext(r.Context())
		*seen = c.Traceparent()
		log.InfoContext(r.Context(), "listing orders")
		return jsonBody(w, `[]`)
	})
	return rt
}

func TestAResolvedContextsFieldsAreOnTheHandlersLogLines(t *testing.T) {
	t.Parallel()
	var seen string
	own := &logSink{}
	tr := newTraced(t, 1, fixedContext(), contextRoutes(&seen, fw.ContextFields(own.logger())))
	res := do(tr, "GET", "/orders", "")
	if res.status != 200 || seen != res.header.Get("traceparent") {
		t.Fatalf("status %d; the handler's context carries %q, the response %q", res.status, seen, res.header.Get("traceparent"))
	}
	var line string
	for l := range strings.SplitSeq(own.String(), "\n") {
		if strings.Contains(l, "listing orders") {
			line = l
		}
	}
	for _, want := range []string{"trace_id=", "span_id=", "client=acme", "correlation_id=", "principal=usr_1"} {
		if !strings.Contains(line, want) {
			t.Errorf("the handler's line lacks %s:\n%s", want, line)
		}
	}
}

func TestTheKeepHeaderNeedsThePermission(t *testing.T) {
	t.Parallel()
	var seen string
	for name, c := range map[string]struct {
		perms   []string
		headers []string
		reason  trace.KeepReason
	}{
		"with the permission":    {[]string{"demo:admin:tracing:capture"}, []string{"X-Trace-Keep", "1"}, trace.KeptAsked},
		"with a wildcard":        {[]string{"demo:admin:*:*"}, []string{"X-Trace-Keep", "1"}, trace.KeptAsked},
		"without the permission": {[]string{"demo:orders:orders:read"}, []string{"X-Trace-Keep", "1"}, trace.KeptNo},
		"without the header":     {[]string{"demo:admin:tracing:capture"}, nil, trace.KeptNo},
		"another value":          {[]string{"demo:admin:tracing:capture"}, []string{"X-Trace-Keep", "true"}, trace.KeptNo},
	} {
		tr := newTraced(t, 0, fixedContext(c.perms...), contextRoutes(&seen, quietLog))
		do(tr, "GET", "/orders", "", c.headers...)
		if r := tr.reasons(); len(r) != 1 || r[0] != c.reason {
			t.Errorf("%s: decided %v, want %v", name, r, c.reason)
		}
		if c.reason == trace.KeptAsked && !strings.HasSuffix(seen, "-01") {
			t.Errorf("%s: the handler's outgoing context %q does not say sampled", name, seen)
		}
	}
}

func TestAServiceAccountIsAVerifiedCaller(t *testing.T) {
	t.Parallel()
	var seen string
	header := "00-" + callerTrace + "-" + callerSpan + "-01"
	as := func(kind fw.PrincipalKind) resolverFunc {
		return func(*http.Request) (fw.Context, error) {
			return fw.ContextFor(fw.MustClientID("acme")).WithPrincipalOfKind(fw.MustPrincipalID("svc_1"), kind), nil
		}
	}
	for name, c := range map[string]struct {
		kind    fw.PrincipalKind
		headers []string
		reason  trace.KeepReason
	}{
		"a service that keeps its trace":       {fw.PrincipalService, []string{"traceparent", header}, trace.KeptCaller},
		"a service that does not":              {fw.PrincipalService, []string{"traceparent", strings.TrimSuffix(header, "1") + "0"}, trace.KeptNo},
		"a user whose browser says sampled":    {fw.PrincipalUser, []string{"traceparent", header}, trace.KeptNo},
		"a service that sent no trace context": {fw.PrincipalService, nil, trace.KeptNo},
	} {
		tr := newTraced(t, 0, as(c.kind), contextRoutes(&seen, quietLog))
		do(tr, "GET", "/orders", "", c.headers...)
		if r := tr.reasons(); len(r) != 1 || r[0] != c.reason {
			t.Errorf("%s: decided %v, want %v", name, r, c.reason)
		}
	}
}

func TestWithoutTracingARequestIsServedAsBefore(t *testing.T) {
	t.Parallel()
	d := compile(t, nil, orderRoutes())
	res := do(d, "GET", "/orders/1", "", "traceparent", "00-"+callerTrace+"-"+callerSpan+"-01", "X-Trace-Keep", "1")
	if res.status != 200 || res.header.Get("traceparent") != "" {
		t.Errorf("status %d, traceparent %q", res.status, res.header.Get("traceparent"))
	}
}

func TestServerBypassRoutesDoNotRecordTraces(t *testing.T) {
	var (
		mu    sync.Mutex
		spans []trace.SpanData
	)
	sink := funcExporter{fn: func(s []trace.SpanData) {
		mu.Lock()
		defer mu.Unlock()
		spans = append(spans, s...)
	}}
	env := map[string]string{
		"APP_ENV":                     "test",
		"HTTP_HOST":                   "127.0.0.1",
		"HTTP_PORT":                   "0",
		"TRACING_SAMPLE_RATIO":        "1",
		"HTTP_METRICS_ENABLED":        "true",
		"HTTP_PROFILING_ENABLED":      "true",
		"HTTP_PROFILING_BEARER_TOKEN": "pr0f",
	}
	app := fw.New("bypass-trace-demo", fw.WithEnvironment(env), fw.WithTraceExporter(sink), fw.WithOutput(io.Discard, io.Discard))
	web := httpfw.Declare(app)
	var srv *httpfw.Server
	running, err := app.Start(t.Context(), func(_ context.Context, b *fw.Boot) (fw.Serve, error) {
		var err error
		srv, err = httpfw.NewServer(b, web, []*httpfw.Routes{orderRoutes()})
		return srv, err
	})
	if err != nil {
		t.Fatal(err)
	}
	if srv == nil {
		t.Fatal("server was not built")
		return
	}
	base := "http://" + srv.Addr()
	for _, target := range []struct {
		path   string
		header []string
	}{
		{"/health/live", nil},
		{"/health/ready", nil},
		{"/metrics", nil},
		{"/debug/pprof/heap", []string{"Authorization", "Bearer pr0f"}},
	} {
		status, h, _ := get(t, base+target.path, target.header...)
		if status != 200 {
			t.Fatalf("%s: status %d", target.path, status)
		}
		if tp := h.Get("traceparent"); tp != "" {
			t.Errorf("%s: got traceparent %q, want bypass routes untraced", target.path, tp)
		}
	}
	if status, _, _ := get(t, base+"/orders/1"); status != 200 {
		t.Fatalf("/orders/1: status %d", status)
	}
	if err := running.Shutdown(); err != nil {
		t.Fatal(err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(spans) != 1 || spans[0].Name != "GET /orders/{id}" {
		t.Errorf("recorded spans = %+v, want only GET /orders/{id}", spans)
	}
}

type funcExporter struct{ fn func([]trace.SpanData) }

func (f funcExporter) Export(_ context.Context, spans []trace.SpanData) error {
	f.fn(spans)
	return nil
}

func (funcExporter) Shutdown(context.Context) error { return nil }
